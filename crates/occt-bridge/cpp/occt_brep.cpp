/// occt_brep.cpp — Production OCCT B-Rep pipeline.
///
/// ## Geometry construction
///
/// PRIMARY: BRepOffsetAPI_MakePipeShell
///   A circular cross-section (radius r) is swept along a TopoDS_Wire spine
///   built from the cleaned G-code polyline points.  Corner transitions at C0
///   kinks in the spine are handled by OCCT's SetTransitionMode:
///     - RightCorner (default): bisecting-plane miter — clean CAD joints, no spheres.
///     - RoundCorner (fallback): spherical cap — only when RightCorner fails.
///
/// OPTIONAL: BRepFilletAPI_MakeFillet
///   When fillet_radius > 0, applied to the finished solid's edges after sweep.
///   This rounds the miter-joint edges at each corner — the correct CAD fillet
///   operation on the торцы (end faces) of the cylinder sections.
///
/// ## Thread safety
///   occt_build_path_solid: thread-safe (OCCT ≥ 7.4 uses atomic handles).
///   occt_export_shapes_step: single-threaded (STEPControl_Writer has global state).

#include "occt_brep.h"

#include <atomic>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <map>
#include <string>
#include <vector>

// OCCT kernel
#include <Standard_Failure.hxx>
#include <Standard_Version.hxx>

// Geometry
#include <gp_Ax2.hxx>
#include <gp_Circ.hxx>
#include <gp_Dir.hxx>
#include <gp_Pnt.hxx>
#include <gp_Vec.hxx>
#include <GC_MakeCircle.hxx>
#include <GC_MakeSegment.hxx>

// B-Rep builders
#include <BRep_Builder.hxx>
#include <BRepFilletAPI_MakeFillet.hxx>
#include <BRepBuilderAPI_MakeEdge.hxx>
#include <BRepBuilderAPI_MakeFace.hxx>
#include <BRepBuilderAPI_MakeWire.hxx>
#include <BRepBuilderAPI_TransitionMode.hxx>
#include <BRepOffsetAPI_MakePipeShell.hxx>
#include <BRepLib.hxx>

// Boolean operations
#include <BOPAlgo_Builder.hxx>
#include <BRepAlgoAPI_Fuse.hxx>

// Shape healing
#include <ShapeFix_Shape.hxx>
#include <ShapeUpgrade_UnifySameDomain.hxx>

// Validation
#include <BRepCheck_Analyzer.hxx>

// Topology
#include <TopoDS.hxx>
#include <TopoDS_Compound.hxx>
#include <TopoDS_Face.hxx>
#include <TopoDS_Shape.hxx>
#include <TopoDS_Wire.hxx>
#include <TopExp.hxx>
#include <TopExp_Explorer.hxx>
#include <TopAbs_ShapeEnum.hxx>
#include <TopTools_IndexedDataMapOfShapeListOfShape.hxx>
#include <TopTools_ListOfShape.hxx>
#include <BRep_Tool.hxx>

// STEP export
#include <STEPControl_Writer.hxx>
#include <IFSelect_ReturnStatus.hxx>

// ── Module-level diagnostics counters (thread-safe) ───────────────────────────
// Incremented in Phase 1 (multi-threaded), read/reset in Phase 2 (single-thread).
static std::atomic<int> s_sweep_ok{0};
static std::atomic<int> s_sweep_fail{0};


// ── Internal helpers ──────────────────────────────────────────────────────────

namespace {

struct Diag {
    int fuse_fail  = 0;
    int total_segs = 0;
};

static void set_err(char* buf, int len, const char* msg) {
    if (buf && len > 0) {
        std::strncpy(buf, msg, static_cast<size_t>(len - 1));
        buf[len - 1] = '\0';
    }
}

// ── Path cleaning and simplification ─────────────────────────────────────────

/// Clean a raw input path:
///   1. Remove consecutive duplicate points (distance < 1e-6 mm).
///   2. Remove machine-precision-collinear interior points.
///
/// Closed-loop paths (pts[0] ≈ pts[N] after Rust weld) are NOT modified here.
/// build_spine() detects the closed topology and the wire builder handles it.
static std::vector<gp_Pnt> clean_path(const OcctPath& path) {
    std::vector<gp_Pnt> out;
    out.reserve(static_cast<size_t>(path.point_count));

    for (int i = 0; i < path.point_count; i++) {
        gp_Pnt p(path.points[i].x, path.points[i].y, path.points[i].z);

        // 1. Remove consecutive duplicates
        if (!out.empty() && p.Distance(out.back()) < 1e-6) continue;

        // 2. Remove machine-precision collinear intermediate points.
        // A point is collinear if the angle to its neighbours is < ~1e-5 rad.
        if (out.size() >= 2) {
            gp_Vec v_in (out[out.size()-2], out[out.size()-1]);
            gp_Vec v_out(out[out.size()-1], p);
            double li = v_in.Magnitude(), lo = v_out.Magnitude();
            if (li > 1e-12 && lo > 1e-12) {
                double dot = (v_in/li).Dot(v_out/lo);
                // dot > 1 - 5e-11  →  angle < ~1e-5 rad  →  remove middle point
                if (dot > 1.0 - 5e-11) { out.back() = p; continue; }
            }
        }
        out.push_back(p);
    }
    return out;
}

// ── Ramer-Douglas-Peucker path simplification ─────────────────────────────────
//
// Removes intermediate points whose perpendicular deviation from the
// chord between their neighbours is less than `eps`.
//
// For pipe sweep, the right epsilon is r/2 (half the tube radius):
//   • Points within r/2 of the chord are geometrically invisible inside
//     the tube — the swept solid looks identical with or without them.
//   • Removing them eliminates sub-radius segments that cause
//     BRepOffsetAPI_MakePipeShell to produce degenerate spherical fillets
//     (fillet radius ≈ r, but the segment it fits into is shorter than r).
//
// Closed-loop paths (first == last point) are handled correctly because
// RDP always preserves the first and last point, and OCCT's wire builder
// detects the coincident vertex and creates a closed wire.

/// Perpendicular distance from point `p` to the infinite line through `a`→`b`.
static double point_line_dist(const gp_Pnt& p, const gp_Pnt& a, const gp_Pnt& b)
{
    gp_Vec ab(a, b);
    gp_Vec ap(a, p);
    const double len_sq = ab.SquareMagnitude();
    if (len_sq < 1e-20) return ap.Magnitude();
    // Project ap onto ab, clamp to [0,1] for segment distance.
    const double t = std::max(0.0, std::min(1.0, ap.Dot(ab) / len_sq));
    gp_Pnt closest(a.X() + t * ab.X(),
                   a.Y() + t * ab.Y(),
                   a.Z() + t * ab.Z());
    return p.Distance(closest);
}

/// Recursive RDP — marks indices to keep in `keep[]`.
static void rdp_recurse(
    const std::vector<gp_Pnt>& pts,
    std::vector<bool>&          keep,
    size_t first, size_t last,
    double eps)
{
    if (last <= first + 1) return;

    double max_d = 0.0;
    size_t max_i = first;
    for (size_t i = first + 1; i < last; ++i) {
        double d = point_line_dist(pts[i], pts[first], pts[last]);
        if (d > max_d) { max_d = d; max_i = i; }
    }

    if (max_d > eps) {
        keep[max_i] = true;
        rdp_recurse(pts, keep, first, max_i, eps);
        rdp_recurse(pts, keep, max_i, last,  eps);
    }
    // else: all intermediate points are within eps of the chord → drop them
}

/// Simplify a polyline with the Ramer-Douglas-Peucker algorithm.
/// Points that deviate less than `eps` from the simplified line are removed.
static std::vector<gp_Pnt> simplify_path(
    const std::vector<gp_Pnt>& pts,
    double eps)
{
    if (pts.size() <= 2) return pts;

    std::vector<bool> keep(pts.size(), false);
    keep.front() = true;
    keep.back()  = true;
    rdp_recurse(pts, keep, 0, pts.size() - 1, eps);

    std::vector<gp_Pnt> out;
    out.reserve(pts.size());
    for (size_t i = 0; i < pts.size(); ++i)
        if (keep[i]) out.push_back(pts[i]);
    return out;
}

// ── Corner-arc collapse ───────────────────────────────────────────────────────
//
// Slicers (Simplify3D, PrusaSlicer, etc.) emit rounded corner transitions as a
// sequence of short G1 moves that approximate a small circular arc.  After RDP
// these micro-segments collapse to 1-2 stubs whose endpoints lie slightly OFF
// the ideal corner position, creating bent geometry instead of a clean miter.
//
// This pass detects clusters of consecutive short segments that collectively
// make a significant direction change and replaces each cluster with the
// mathematically exact corner vertex — the intersection of the incoming and
// outgoing tangent lines.
//
// Threshold: segments shorter than `short_thresh` are "arc stubs".
// After RDP(eps=r), a slicer corner arc (radius ≈ 0.3 mm, angle 90°) always
// collapses to exactly ONE stub of length = chord ≈ 0.42–0.50 mm.
// We use max(3*r, 0.6) so that:
//   • With r = 0.20 mm: threshold = 0.60 mm  →  catches 0.45 mm stubs  ✓
//   • With r = 0.25 mm: threshold = 0.75 mm  →  catches 0.45 mm stubs  ✓
//   • min_turn_rad = 15° prevents collapsing genuinely straight short segs.
// Real connecting segments between adjacent lines are ≥ 0.87 mm (for 1.5 mm
// line spacing and arc radius 0.3 mm), well above the threshold.
//
// Result: every corner becomes a single clean vertex at the line intersection,
// suitable for BRepBuilderAPI_RightCorner without degenerate miter geometry.

// Compute 2D line-line intersection (infinite lines, XY-projected).
// Line 1: through A in direction dA.   Line 2: through B in direction dB.
// Returns true and sets `out` if lines are not parallel.
static bool line_isect_xy(
    const gp_Pnt& A, const gp_Vec& dA,
    const gp_Pnt& B, const gp_Vec& dB,
    gp_Pnt&       out)
{
    // cross of 2-D projections
    const double cx = dA.X() * dB.Y() - dA.Y() * dB.X();
    if (std::fabs(cx) < 1e-12) return false;               // parallel
    const double dx = B.X() - A.X();
    const double dy = B.Y() - A.Y();
    const double t  = (dx * dB.Y() - dy * dB.X()) / cx;
    out = gp_Pnt(A.X() + t * dA.X(),
                 A.Y() + t * dA.Y(),
                 A.Z() + t * dA.Z());   // Z follows the incoming tangent line
    return true;
}

static std::vector<gp_Pnt> collapse_corner_arcs(
    const std::vector<gp_Pnt>& src,
    double r)
{
    // After RDP(eps=r), a 90° slicer corner arc (slicer arc radius ≈ 0.3 mm)
    // reduces to one stub of length ≈ chord = 0.42 mm.
    // Use 2*r as the "short segment" threshold — safe because:
    //   • For r = 0.25 mm: threshold = 0.50 mm > 0.42 mm (catches the stub)
    //     and the shortest real straight segment in typical G-code is ≥ 0.87 mm.
    //   • The additional min_turn_rad check prevents collapsing truly straight
    //     short segments that happen to be < 2*r.
    // Minimum threshold 0.6 mm covers arc stubs regardless of r value.
    // (Slicer arc chord for 90° turn with R≈0.3 mm is ~0.42 mm; using 0.6 mm
    //  gives comfortable margin while staying well below real segments ≥0.87 mm.)
    const double short_thresh  = std::max(3.0 * r, 0.6);
    const double min_turn_rad  = 15.0 * M_PI / 180.0; // 15° minimum turn to qualify

    const size_t n = src.size();
    if (n < 3) return src;

    // Precompute segment lengths.
    std::vector<double> slen(n - 1);
    for (size_t k = 0; k + 1 < n; ++k)
        slen[k] = src[k].Distance(src[k + 1]);

    std::vector<gp_Pnt> out;
    out.reserve(n);
    size_t i = 0;

    while (i < n) {
        // Always keep src[i].
        out.push_back(src[i]);

        // No outgoing segment from the last point.
        if (i + 1 >= n) { ++i; continue; }

        // Long segment → move on.
        if (slen[i] >= short_thresh) { ++i; continue; }

        // Short segment starting at i — find end of the short-seg cluster.
        size_t j = i;
        while (j + 1 < n - 1 && slen[j + 1] < short_thresh)
            ++j;
        // Cluster occupies segment indices i..j (points src[i]..src[j+1]).
        // src[i] has already been pushed as out.back().

        // Need ≥ 2 points in `out` to define an incoming direction.
        if (out.size() < 2 || j + 2 >= n) {
            // No incoming direction or cluster is at the very end — keep as-is.
            for (size_t k = i + 1; k <= j + 1; ++k)
                out.push_back(src[k]);
            i = j + 1;
            continue;
        }

        // Incoming direction: from the previous long-segment endpoint toward src[i].
        const gp_Pnt& P_prev = out[out.size() - 2]; // last kept point before src[i]
        const gp_Pnt& P_in   = out.back();            // = src[i]
        const gp_Vec  dir_in(P_prev, P_in);
        const double  lin = dir_in.Magnitude();

        // Outgoing direction: the first long segment AFTER the cluster.
        const gp_Vec  dir_out(src[j + 1], src[j + 2]);
        const double  lout = dir_out.Magnitude();

        if (lin < 1e-10 || lout < 1e-10) {
            for (size_t k = i + 1; k <= j + 1; ++k)
                out.push_back(src[k]);
            i = j + 1;
            continue;
        }

        // Total turn angle across the cluster.
        const gp_Vec uin  = dir_in  / lin;
        const gp_Vec uout = dir_out / lout;
        const double cval = std::max(-1.0, std::min(1.0, uin.Dot(uout)));
        const double turn = std::acos(cval);

        if (turn < min_turn_rad) {
            // Barely any turn — keep all cluster points unchanged.
            for (size_t k = i + 1; k <= j + 1; ++k)
                out.push_back(src[k]);
            i = j + 1;
            continue;
        }

        // Significant turn → collapse the entire cluster to one corner vertex.
        // Remove src[i] (= out.back()) — it is part of the arc, not the corner.
        out.pop_back();

        gp_Pnt corner;
        if (line_isect_xy(P_in, dir_in, src[j + 1], dir_out, corner)) {
            out.push_back(corner);
        } else {
            // Lines are parallel (≥180° U-turn or degenerate) — keep src[i].
            out.push_back(P_in);
            for (size_t k = i + 1; k <= j; ++k)
                out.push_back(src[k]);
        }

        // Skip past all cluster interior points; src[j+1] is picked up next.
        i = j + 1;
    }

    return out;
}

// ── Shape healing ─────────────────────────────────────────────────────────────

static TopoDS_Shape heal_shape(const TopoDS_Shape& s) {
    if (s.IsNull()) return s;
    TopoDS_Shape w = s;
    try {
        ShapeFix_Shape fx(w);
        fx.Perform();
        if (!fx.Shape().IsNull()) w = fx.Shape();
    } catch (const Standard_Failure& e) {
        std::fprintf(stderr, "[occt-bridge] ShapeFix threw: %s\n",
            e.GetMessageString());
    }
    try {
        ShapeUpgrade_UnifySameDomain u(w, true, true, false);
        u.Build();
        if (!u.Shape().IsNull()) w = u.Shape();
    } catch (const Standard_Failure& e) {
        std::fprintf(stderr, "[occt-bridge] UnifySameDomain threw: %s\n",
            e.GetMessageString());
    }
    return w;
}

// ── Validation ────────────────────────────────────────────────────────────────

static bool validate_shape(const TopoDS_Shape& s, const char* label) {
    if (s.IsNull()) return false;
    try {
        // Standard_False: check only top-level shape topology.
        // Standard_True recurses into all sub-shapes and is O(n_faces²) —
        // prohibitively slow for models with thousands of faces.
        BRepCheck_Analyzer a(s, Standard_False);
        if (a.IsValid()) return true;
        std::fprintf(stderr,
            "[occt-bridge] BRepCheck: INVALID shape (%s)\n", label);
        return false;
    } catch (const Standard_Failure& e) {
        std::fprintf(stderr, "[occt-bridge] BRepCheck threw (%s): %s\n",
            label, e.GetMessageString());
        return false;
    }
}

// ── Count top-level solids ────────────────────────────────────────────────────

static int count_solids(const TopoDS_Shape& s) {
    if (s.IsNull()) return 0;
    int n = 0;
    for (TopExp_Explorer ex(s, TopAbs_SOLID); ex.More(); ex.Next()) ++n;
    return n > 0 ? n : 1;
}

// ── Edge fillet (applied to the finished solid) ───────────────────────────────
//
// When fillet_radius > 0, BRepFilletAPI_MakeFillet rounds the edges of the
// finished swept solid.  This is the standard CAD "fillet edge" operation:
// it rounds the sharp miter-joint edges at each corner of the path, producing
// smooth transitions between adjacent cylinder sections.
//
// Unlike the old spine-arc approach (which bent the PATH itself creating a
// curved tube), this operates on the SOLID's edges after sweeping — the
// correct approach for rounding the торцы (end faces) of cylinders.

static TopoDS_Shape apply_edge_fillet(const TopoDS_Shape& solid, double R)
{
    if (R <= 0.0 || solid.IsNull()) return solid;
    try {
        // BRepFilletAPI_MakeFillet requires that every added edge be shared by
        // exactly 2 DISTINCT faces.  Cylindrical swept solids contain "seam"
        // edges — where the periodic parametric surface wraps onto itself —
        // that have only 1 adjacent face.  Adding a seam edge causes the entire
        // fillet operation to fail with IsDone()=false.
        //
        // Build an edge→faces map so we can filter before adding.
        TopoDS_Shape target = heal_shape(solid);   // UnifySameDomain first
        if (target.IsNull()) target = solid;

        TopTools_IndexedDataMapOfShapeListOfShape edge_face_map;
        TopExp::MapShapesAndAncestors(
            target, TopAbs_EDGE, TopAbs_FACE, edge_face_map);

        BRepFilletAPI_MakeFillet mk(target);
        int added = 0;
        for (int i = 1; i <= edge_face_map.Extent(); ++i) {
            const TopoDS_Edge& e =
                TopoDS::Edge(edge_face_map.FindKey(i));

            // Skip degenerate edges (collapsed geometry at cone apex, etc.)
            if (BRep_Tool::Degenerated(e)) continue;

            // Seam / boundary edges: must have exactly 2 adjacent faces.
            const TopTools_ListOfShape& faces = edge_face_map(i);
            if (faces.Extent() != 2) continue;

            // Seam on a periodic surface: both face slots hold the same face.
            if (faces.First().IsSame(faces.Last())) continue;

            mk.Add(R, e);
            ++added;
        }

        if (added == 0) {
            std::fprintf(stderr,
                "[occt-bridge] edge fillet: no valid edges found "
                "(R=%.3f) — keeping original\n", R);
            return solid;
        }

        std::fprintf(stderr,
            "[occt-bridge] edge fillet: attempting %d edges (R=%.3f)\n",
            added, R);
        mk.Build();

        if (!mk.IsDone() || mk.Shape().IsNull()) {
            std::fprintf(stderr,
                "[occt-bridge] edge fillet: Build not done "
                "(R=%.3f) — keeping original\n", R);
            return solid;
        }

        // BRepFilletAPI_MakeFillet can return IsDone=true but produce
        // degenerate topology.  Always validate before accepting.
        {
            BRepCheck_Analyzer chk(mk.Shape(), Standard_False);
            if (!chk.IsValid()) {
                std::fprintf(stderr,
                    "[occt-bridge] edge fillet: result invalid (R=%.3f) "
                    "— keeping original\n", R);
                return solid;
            }
        }

        std::fprintf(stderr,
            "[occt-bridge] edge fillet: ok (R=%.3f)\n", R);
        return mk.Shape();

    } catch (const Standard_Failure& e) {
        std::fprintf(stderr,
            "[occt-bridge] edge fillet exception (R=%.3f): %s "
            "— keeping original\n", R, e.GetMessageString());
    } catch (...) {
        std::fprintf(stderr,
            "[occt-bridge] edge fillet: unknown exception (R=%.3f) "
            "— keeping original\n", R);
    }
    return solid;
}

// ── PRIMARY: BRepOffsetAPI_MakePipeShell sweep ────────────────────────────────
//
// Builds a swept solid from a straight-segment polyline:
//   1. TopoDS_Wire spine built from point-to-point line edges.
//   2. Circular TopoDS_Wire profile (radius r) at spine start.
//   3. BRepOffsetAPI_MakePipeShell sweep → MakeSolid().
//   4. Optionally: BRepFilletAPI_MakeFillet rounds the corner edges.
//
// Corner transitions at C0 kinks:
//   RightCorner (default): flat bisecting-plane miter — no spheres.
//   RoundCorner (fallback): spherical cap — only if RightCorner fails.

static TopoDS_Shape try_pipe_sweep(
    const std::vector<gp_Pnt>& pts,
    double r,
    double fuzzy,
    BRepBuilderAPI_TransitionMode trans_mode)
{
    const char* mode_name =
        (trans_mode == BRepBuilderAPI_RightCorner) ? "RightCorner" : "RoundCorner";

    if (pts.size() < 2) return {};

    // ── 1. Build spine wire from straight segments ───────────────────────────
    BRepBuilderAPI_MakeWire wire_builder;
    int n_edges = 0;

    for (size_t i = 0; i + 1 < pts.size(); ++i) {
        if (pts[i].Distance(pts[i + 1]) < 1e-9) continue;
        try {
            BRepBuilderAPI_MakeEdge edge(pts[i], pts[i + 1]);
            if (!edge.IsDone()) {
                std::fprintf(stderr,
                    "[occt-bridge] pipe(%s): edge %zu build failed\n",
                    mode_name, i);
                return {};
            }
            wire_builder.Add(edge.Edge());
            if (wire_builder.Error() != BRepBuilderAPI_WireDone) {
                std::fprintf(stderr,
                    "[occt-bridge] pipe(%s): wire add failed at %zu (error=%d)\n",
                    mode_name, i, static_cast<int>(wire_builder.Error()));
                return {};
            }
            ++n_edges;
        } catch (const Standard_Failure& e) {
            std::fprintf(stderr,
                "[occt-bridge] pipe(%s): edge %zu exception: %s\n",
                mode_name, i, e.GetMessageString());
            return {};
        }
    }

    if (!wire_builder.IsDone() || n_edges == 0) {
        std::fprintf(stderr,
            "[occt-bridge] pipe(%s): spine wire not done (n_edges=%d)\n",
            mode_name, n_edges);
        return {};
    }

    TopoDS_Wire spine_wire = wire_builder.Wire();

    // ── 2. Build circular profile at spine start ─────────────────────────────
    const gp_Pnt& spine_start = pts[0];
    gp_Dir first_tangent;
    {
        bool found = false;
        for (size_t i = 0; i + 1 < pts.size(); ++i) {
            gp_Vec v(pts[i], pts[i + 1]);
            if (v.Magnitude() > 1e-9) {
                first_tangent = gp_Dir(v);
                found = true;
                break;
            }
        }
        if (!found) {
            std::fprintf(stderr,
                "[occt-bridge] pipe(%s): no non-degenerate tangent\n", mode_name);
            return {};
        }
    }

    TopoDS_Wire profile;
    try {
        gp_Ax2 ax(spine_start, first_tangent);
        GC_MakeCircle circ_maker(ax, r);
        if (!circ_maker.IsDone()) {
            std::fprintf(stderr,
                "[occt-bridge] pipe(%s): GC_MakeCircle failed\n", mode_name);
            return {};
        }
        BRepBuilderAPI_MakeEdge circ_edge(circ_maker.Value());
        if (!circ_edge.IsDone()) {
            std::fprintf(stderr,
                "[occt-bridge] pipe(%s): circle edge failed\n", mode_name);
            return {};
        }
        BRepBuilderAPI_MakeWire pw;
        pw.Add(circ_edge.Edge());
        if (!pw.IsDone()) {
            std::fprintf(stderr,
                "[occt-bridge] pipe(%s): profile wire failed\n", mode_name);
            return {};
        }
        profile = pw.Wire();
    } catch (const Standard_Failure& e) {
        std::fprintf(stderr,
            "[occt-bridge] pipe(%s): profile exception: %s\n",
            mode_name, e.GetMessageString());
        return {};
    }

    // ── 3. Sweep ─────────────────────────────────────────────────────────────
    try {
        BRepOffsetAPI_MakePipeShell pipe(spine_wire);
        pipe.SetTolerance(fuzzy, 1e-3, fuzzy);
        pipe.SetTransitionMode(trans_mode);
        pipe.Add(profile, Standard_False, Standard_True);
        pipe.Build();

        if (!pipe.IsDone()) {
            std::fprintf(stderr,
                "[occt-bridge] pipe(%s): Build failed (status=%d)\n",
                mode_name, static_cast<int>(pipe.GetStatus()));
            return {};
        }

        pipe.MakeSolid();
        TopoDS_Shape result = pipe.Shape();

        if (result.IsNull()) {
            std::fprintf(stderr,
                "[occt-bridge] pipe(%s): solid is null after MakeSolid\n",
                mode_name);
            return {};
        }

        // Validate for short segments where miter/sphere geometry can degenerate.
        {
            double min_seg = std::numeric_limits<double>::max();
            for (size_t i = 0; i + 1 < pts.size(); ++i) {
                double d = pts[i].Distance(pts[i + 1]);
                if (d > 1e-9) min_seg = std::min(min_seg, d);
            }
            if (min_seg < 3.0 * r) {
                try {
                    BRepCheck_Analyzer chk(result, Standard_False);
                    if (!chk.IsValid()) {
                        std::fprintf(stderr,
                            "[occt-bridge] pipe(%s): BRepCheck invalid "
                            "(min_seg=%.3f r=%.3f) — falling back\n",
                            mode_name, min_seg, r);
                        return {};
                    }
                } catch (const Standard_Failure& e) {
                    std::fprintf(stderr,
                        "[occt-bridge] pipe(%s): BRepCheck threw: %s — falling back\n",
                        mode_name, e.GetMessageString());
                    return {};
                }
            }
        }

        return result;

    } catch (const Standard_Failure& e) {
        std::fprintf(stderr,
            "[occt-bridge] pipe(%s): sweep exception: %s\n",
            mode_name, e.GetMessageString());
        return {};
    }
}

// ── Per-group fuse helpers (used only in export Phase 2) ─────────────────────

static bool batch_fuse(
    const std::vector<TopoDS_Shape>& shapes,
    double fuzzy,
    TopoDS_Shape& result)
{
    if (shapes.empty()) return false;
    if (shapes.size() == 1) { result = shapes[0]; return true; }
    BOPAlgo_Builder b;
    b.SetFuzzyValue(fuzzy);
    for (const auto& s : shapes) b.AddArgument(s);
    b.Perform();
    if (b.HasErrors() || b.Shape().IsNull()) return false;
    result = b.Shape();
    return true;
}

static TopoDS_Shape sequential_fuse(
    const std::vector<TopoDS_Shape>& shapes,
    double fuzzy,
    Diag& diag)
{
    if (shapes.empty()) return {};
    TopoDS_Shape acc = shapes[0];
    for (size_t i = 1; i < shapes.size(); i++) {
        BRepAlgoAPI_Fuse op(acc, shapes[i]);
        op.SetFuzzyValue(fuzzy);
        op.Build();
        if (op.IsDone() && !op.Shape().IsNull()) {
            acc = op.Shape();
        } else {
            ++diag.fuse_fail;
            std::fprintf(stderr,
                "[occt-bridge] sequential_fuse step %zu failed\n", i);
        }
    }
    return acc;
}

// ── Single-logic build: BRepOffsetAPI_MakePipeShell sweep ────────────────────
//
// One approach for every path, regardless of length or segment density:
//   1. Build a TopoDS_Wire spine from the cleaned polyline.
//   2. Sweep a circular cross-section (radius r) along the spine.
//   3. Cap the ends → closed solid.
//
// Corner transitions (C0 kinks in the spine):
//   RightCorner (default): flat miter bisector at every kink — no spheres,
//       clean CAD geometry.  Requires segment_length > r/tan(θ/2); may fail
//       on very short segments at sharp angles.
//   RoundCorner (last resort): spherical fillet.  Never fails geometrically
//       but inserts spheres at every kink — used only when RightCorner fails.
//
// If both modes fail (degenerate geometry), the path is skipped and logged.
// No capsule-union, no chunking — one wire, one sweep, one solid.
//
// use_pipe_shell:
//   0 (default) → RightCorner preferred, RoundCorner as last-resort fallback
//   1           → RoundCorner preferred, RightCorner as alternate
//  <0           → RightCorner only (skip alternate)

static TopoDS_Shape build_path_solid(
    const std::vector<gp_Pnt>& pts,
    double r,
    double fuzzy,
    int    use_pipe_shell,
    double fillet_radius,
    Diag&  diag)
{
    if (pts.size() < 2) return {};

    const BRepBuilderAPI_TransitionMode preferred =
        (use_pipe_shell == 1) ? BRepBuilderAPI_RoundCorner
                              : BRepBuilderAPI_RightCorner;
    const BRepBuilderAPI_TransitionMode alternate =
        (use_pipe_shell == 1) ? BRepBuilderAPI_RightCorner
                              : BRepBuilderAPI_RoundCorner;

    const char* pref_name = (preferred == BRepBuilderAPI_RoundCorner)
                            ? "RoundCorner" : "RightCorner";
    const char* alt_name  = (alternate  == BRepBuilderAPI_RoundCorner)
                            ? "RoundCorner" : "RightCorner";

    // Attempt 1: preferred corner mode.
    TopoDS_Shape s = try_pipe_sweep(pts, r, fuzzy, preferred);
    if (!s.IsNull()) {
        diag.total_segs += static_cast<int>(pts.size() - 1);
        s_sweep_ok.fetch_add(1, std::memory_order_relaxed);
        if (fillet_radius > 0.0)
            s = apply_edge_fillet(s, fillet_radius);
        return s;
    }

    // Attempt 2: alternate corner mode.
    if (use_pipe_shell >= 0) {
        std::fprintf(stderr,
            "[occt-bridge] %s failed (%zu pts) — trying %s\n",
            pref_name, pts.size(), alt_name);

        s = try_pipe_sweep(pts, r, fuzzy, alternate);
        if (!s.IsNull()) {
            diag.total_segs += static_cast<int>(pts.size() - 1);
            s_sweep_ok.fetch_add(1, std::memory_order_relaxed);
            if (fillet_radius > 0.0)
                s = apply_edge_fillet(s, fillet_radius);
            return s;
        }
    }

    // Both modes failed — degenerate path geometry.
    std::fprintf(stderr,
        "[occt-bridge] %s + %s both failed for %zu-pt path — path skipped\n",
        pref_name, alt_name, pts.size());
    s_sweep_fail.fetch_add(1, std::memory_order_relaxed);
    return {};
}

// ── Per-group fuse (for per-layer / whole-model export) ───────────────────────

static TopoDS_Shape fuse_group(
    const std::vector<TopoDS_Shape>& shapes,
    double fuzzy,
    Diag& diag)
{
    if (shapes.empty()) return {};
    if (shapes.size() == 1) return shapes[0];

    TopoDS_Shape res;
    bool ok = false;
    try { ok = batch_fuse(shapes, fuzzy, res); }
    catch (const Standard_Failure& e) {
        std::fprintf(stderr, "[occt-bridge] fuse_group batch threw: %s\n",
            e.GetMessageString());
        ++diag.fuse_fail;
    }

    if (!ok || res.IsNull()) {
        ++diag.fuse_fail;
        try { res = sequential_fuse(shapes, fuzzy, diag); }
        catch (const Standard_Failure& e) {
            std::fprintf(stderr, "[occt-bridge] fuse_group seq threw: %s\n",
                e.GetMessageString());
            ++diag.fuse_fail;
        }
    }

    if (res.IsNull()) {
        BRep_Builder bb;
        TopoDS_Compound c;
        bb.MakeCompound(c);
        for (const auto& s : shapes) bb.Add(c, s);
        res = c;
        std::fprintf(stderr,
            "[occt-bridge] fuse_group: all attempts failed — "
            "exporting %zu bodies as compound.\n", shapes.size());
    }

    int n = count_solids(res);
    if (n > 1) {
        std::fprintf(stderr,
            "[occt-bridge] WARNING: fuse_group → %d bodies (expected 1). "
            "Check for gaps in the path.\n", n);
    }
    return res;
}

} // anonymous namespace

// ── Public C API ──────────────────────────────────────────────────────────────

extern "C" {

// ── Phase 1: build one path's solid ──────────────────────────────────────────

void* occt_build_path_solid(
    const OcctPath*   path,
    const OcctParams* params,
    char*             err_buf,
    int32_t           err_buf_len)
{
    if (!path || !params || path->point_count < 2) {
        set_err(err_buf, err_buf_len, "occt_build_path_solid: invalid input");
        return nullptr;
    }

    Diag d;
    const double r             = params->radius;
    const double fuzzy         = params->fuzzy_tolerance;
    const int    mode          = params->use_pipe_shell;
    const double fillet_radius = params->fillet_radius;

    try {
        std::vector<gp_Pnt> pts = clean_path(*path);
        if (pts.size() < 2) {
            set_err(err_buf, err_buf_len,
                "occt_build_path_solid: path too short after cleaning");
            return nullptr;
        }

        // Simplify the polyline with Ramer-Douglas-Peucker before sweep.
        //
        // Epsilon = r (full tube radius).
        //
        // Any path feature whose perpendicular deviation from the simplified
        // chord is smaller than the tube radius is geometrically invisible in
        // the final solid — the tube wall completely covers it.  Removing such
        // points has two benefits:
        //
        //   1. Arc-approximation micro-segments (G-code represents curves as
        //      many short G1 moves) are collapsed: a 45° arc with 12 x 0.15 mm
        //      moves becomes 2 key points → one clean miter joint instead of
        //      12 degenerate micro-miters.
        //
        //   2. After RDP(r) the remaining segments are long enough for
        //      BRepBuilderAPI_RightCorner to succeed: RightCorner requires
        //      segment_length > r / tan(θ/2).  With all sub-r features removed
        //      this condition is satisfied for all typical FDM turn angles.
        //
        // Corners are preserved exactly: any point with deviation > r from the
        // chord between its neighbours is always kept.
        {
            const double rdp_eps = r;          // full radius — physically invisible threshold
            const size_t before  = pts.size();
            pts = simplify_path(pts, rdp_eps);
            if (pts.size() < before) {
                std::fprintf(stderr,
                    "[occt-bridge] RDP: %zu → %zu pts  eps=%.3f mm\n",
                    before, pts.size(), rdp_eps);
            }
        }

        // Collapse slicer corner-arc stubs to exact line-line intersections.
        //
        // After RDP, each slicer corner arc (Simplify3D, PrusaSlicer…) leaves
        // one short "stub" segment (~0.45 mm for a 90° arc with R≈0.3 mm) whose
        // endpoints sit off the true corner position.  collapse_corner_arcs()
        // finds these stubs and replaces them with the mathematically exact corner
        // vertex, producing clean miter joints for BRepBuilderAPI_RightCorner.
        {
            const size_t before = pts.size();
            pts = collapse_corner_arcs(pts, r);
            if (pts.size() < before) {
                std::fprintf(stderr,
                    "[occt-bridge] arc-collapse: %zu → %zu pts\n",
                    before, pts.size());
            }
        }

        // Clean up collinear artifacts introduced by arc collapse.
        //
        // collapse_corner_arcs() snaps corners to the line intersection but
        // leaves behind the original arc endpoints as collinear intermediate
        // points on the adjacent straight segments (e.g., the arc1_end still
        // sits on the now-extended horizontal run).  A second RDP pass with a
        // tight tolerance removes these redundant collinear points, leaving a
        // minimal, clean polyline: one vertex per real corner, no extras.
        {
            const size_t before = pts.size();
            pts = simplify_path(pts, 1e-4);   // ~0.1 µm — removes exact collinear pts
            if (pts.size() < before) {
                std::fprintf(stderr,
                    "[occt-bridge] collinear-cleanup: %zu → %zu pts\n",
                    before, pts.size());
            }
        }

        if (pts.size() < 2) {
            set_err(err_buf, err_buf_len,
                "occt_build_path_solid: path degenerate after RDP simplification");
            return nullptr;
        }

        TopoDS_Shape solid = build_path_solid(pts, r, fuzzy, mode, fillet_radius, d);

        if (solid.IsNull()) {
            set_err(err_buf, err_buf_len,
                "occt_build_path_solid: all build attempts failed");
            return nullptr;
        }

        // Per-path healing is skipped here: heal_shape() calls ShapeFix and
        // ShapeUpgrade_UnifySameDomain which are expensive on many small solids.
        // Group-level healing in occt_export_shapes_step is sufficient.

        return new TopoDS_Shape(std::move(solid));
    }
    catch (const Standard_Failure& e) {
        char msg[512];
        std::snprintf(msg, sizeof(msg),
            "OCCT failure in build_path_solid: %s", e.GetMessageString());
        set_err(err_buf, err_buf_len, msg);
        return nullptr;
    }
    catch (const std::exception& e) {
        char msg[512];
        std::snprintf(msg, sizeof(msg),
            "exception in build_path_solid: %s", e.what());
        set_err(err_buf, err_buf_len, msg);
        return nullptr;
    }
    catch (...) {
        // Catches Windows SEH (access violation, stack overflow, etc.) when
        // compiled with /EHa.  Prevents OCCT internal errors from killing
        // the whole process — the export fails gracefully instead.
        set_err(err_buf, err_buf_len,
            "OCCT internal error (structured exception) in build_path_solid");
        return nullptr;
    }
}

void occt_free_shape(void* handle) {
    delete static_cast<TopoDS_Shape*>(handle);
}

// ── Phase 2: assemble + STEP export ──────────────────────────────────────────

int32_t occt_export_shapes_step(
    void* const*      handles,
    const uint32_t*   layer_ids,
    int32_t           shape_count,
    const OcctParams* params,
    const char*       output_path,
    OcctDiagnostics*  diag_out,
    char*             err_buf,
    int32_t           err_buf_len)
{
    OcctDiagnostics dl{};
    dl.input_paths = shape_count;

    // Read and reset Phase-1 counters (Phase 2 is single-threaded).
    dl.cylinders_created = s_sweep_ok.exchange(0, std::memory_order_relaxed);
    dl.spheres_created   = s_sweep_fail.exchange(0, std::memory_order_relaxed);

    if (!handles || shape_count <= 0) {
        set_err(err_buf, err_buf_len, "occt_export_shapes_step: no shapes");
        if (diag_out) *diag_out = dl;
        return -1;
    }

    Diag d;

    try {
        // Collect valid shapes.
        std::vector<TopoDS_Shape> solids;
        std::vector<uint32_t>    layers;
        solids.reserve(static_cast<size_t>(shape_count));
        layers.reserve(static_cast<size_t>(shape_count));

        for (int i = 0; i < shape_count; i++) {
            if (!handles[i]) continue;
            const auto& s = *static_cast<const TopoDS_Shape*>(handles[i]);
            if (s.IsNull()) continue;
            solids.push_back(s);
            layers.push_back(layer_ids ? layer_ids[i] : 0);
        }

        if (solids.empty()) {
            set_err(err_buf, err_buf_len,
                "occt_export_shapes_step: all shape handles are null");
            if (diag_out) *diag_out = dl;
            return -2;
        }

        const double fuzzy       = params->fuzzy_tolerance;
        const int    fuse_mode   = params->fuse_mode;
        const double solid_fillet = params->solid_fillet_radius;

        // Group and fuse.
        std::vector<TopoDS_Shape> final_solids;

        if (fuse_mode == 0 /*per_path*/) {
            if (solid_fillet > 0.0) {
                for (const auto& s : solids) {
                    // heal_shape is called inside apply_edge_fillet already,
                    // but push the healed result even if fillet fails.
                    TopoDS_Shape f = apply_edge_fillet(s, solid_fillet);
                    final_solids.push_back(f);
                }
            } else {
                final_solids = solids;
            }
            std::fprintf(stderr,
                "[occt-bridge] export: per_path — %zu bodies\n",
                final_solids.size());

        } else if (fuse_mode == 1 /*per_layer*/) {
            std::map<uint32_t, std::vector<TopoDS_Shape>> layer_map;
            for (size_t i = 0; i < solids.size(); i++)
                layer_map[layers[i]].push_back(solids[i]);
            for (auto& [layer, group] : layer_map) {
                std::fprintf(stderr,
                    "[occt-bridge] per_layer: layer %u — fusing %zu paths\n",
                    layer, group.size());
                TopoDS_Shape merged = fuse_group(group, fuzzy, d);
                merged = heal_shape(merged);
                if (solid_fillet > 0.0 && !merged.IsNull())
                    merged = apply_edge_fillet(merged, solid_fillet);
                if (!merged.IsNull()) final_solids.push_back(merged);
            }

        } else /*whole_model*/ {
            std::fprintf(stderr,
                "[occt-bridge] whole_model: fusing %zu bodies\n", solids.size());
            TopoDS_Shape merged = fuse_group(solids, fuzzy, d);
            merged = heal_shape(merged);
            if (solid_fillet > 0.0 && !merged.IsNull())
                merged = apply_edge_fillet(merged, solid_fillet);
            if (!merged.IsNull()) final_solids.push_back(merged);
        }

        if (final_solids.empty()) {
            set_err(err_buf, err_buf_len,
                "occt_export_shapes_step: no valid bodies after fuse");
            if (diag_out) *diag_out = dl;
            return -10;
        }

        // Validate.
        bool all_valid = true;
        for (size_t i = 0; i < final_solids.size(); i++) {
            char label[64];
            std::snprintf(label, sizeof(label), "solid_%zu", i);
            if (!validate_shape(final_solids[i], label)) all_valid = false;
        }
        dl.brep_valid = all_valid ? 1 : 0;

        int total_bodies = 0;
        for (const auto& s : final_solids) total_bodies += count_solids(s);
        dl.connected_bodies = total_bodies;
        dl.fuse_failures    = d.fuse_fail;

        // Build output shape.
        TopoDS_Shape output;
        if (final_solids.size() == 1) {
            output = final_solids[0];
        } else {
            BRep_Builder bb;
            TopoDS_Compound compound;
            bb.MakeCompound(compound);
            for (const auto& s : final_solids) bb.Add(compound, s);
            output = compound;
        }

        // STEP export.
        std::fprintf(stderr,
            "[occt-bridge] Writing STEP: %zu bodies → %s\n",
            final_solids.size(), output_path);

        STEPControl_Writer writer;
        writer.Model(Standard_True);

        IFSelect_ReturnStatus xfr = writer.Transfer(output, STEPControl_AsIs);
        if (xfr != IFSelect_RetDone) {
            char msg[256];
            std::snprintf(msg, sizeof(msg),
                "STEPControl_Writer::Transfer failed (status=%d)",
                static_cast<int>(xfr));
            set_err(err_buf, err_buf_len, msg);
            dl.step_ok = 0;
            if (diag_out) *diag_out = dl;
            return -20;
        }

        IFSelect_ReturnStatus wst = writer.Write(output_path);
        if (wst != IFSelect_RetDone) {
            char msg[256];
            std::snprintf(msg, sizeof(msg),
                "STEPControl_Writer::Write failed (status=%d) → %s",
                static_cast<int>(wst), output_path);
            set_err(err_buf, err_buf_len, msg);
            dl.step_ok = 0;
            if (diag_out) *diag_out = dl;
            return -21;
        }

        dl.step_ok = 1;

        std::fprintf(stderr,
            "[occt-bridge] Done: bodies=%d sweep_ok=%d fallback=%d "
            "fuse_fail=%d valid=%s STEP=%s\n",
            dl.connected_bodies,
            dl.cylinders_created,
            dl.spheres_created,
            dl.fuse_failures,
            dl.brep_valid ? "YES" : "NO",
            dl.step_ok    ? "OK"  : "FAIL");
    }
    catch (const Standard_Failure& e) {
        char msg[512];
        std::snprintf(msg, sizeof(msg), "OCCT failure: %s", e.GetMessageString());
        set_err(err_buf, err_buf_len, msg);
        if (diag_out) *diag_out = dl;
        return -100;
    }
    catch (const std::exception& e) {
        char msg[512];
        std::snprintf(msg, sizeof(msg), "exception: %s", e.what());
        set_err(err_buf, err_buf_len, msg);
        if (diag_out) *diag_out = dl;
        return -101;
    }
    catch (...) {
        // Catches Windows SEH (access violation, etc.) when compiled with /EHa.
        set_err(err_buf, err_buf_len,
            "OCCT internal error (structured exception) in export_shapes_step");
        if (diag_out) *diag_out = dl;
        return -102;
    }

    if (diag_out) *diag_out = dl;
    return 0;
}

// ── Convenience: all-in-one ───────────────────────────────────────────────────

int32_t occt_export_step(
    const OcctPath*   paths,
    int32_t           path_count,
    const OcctParams* params,
    const char*       output_path,
    OcctDiagnostics*  diag_out,
    char*             err_buf,
    int32_t           err_buf_len)
{
    if (!paths || path_count <= 0) {
        set_err(err_buf, err_buf_len, "occt_export_step: no paths");
        if (diag_out) *diag_out = {};
        return -1;
    }

    // Phase 1: build each path's solid.
    std::vector<void*> handles;
    handles.reserve(static_cast<size_t>(path_count));
    std::vector<uint32_t> layer_ids;
    layer_ids.reserve(static_cast<size_t>(path_count));

    for (int i = 0; i < path_count; i++) {
        char local_err[512] = {};
        void* h = occt_build_path_solid(&paths[i], params,
                                        local_err, sizeof(local_err));
        if (!h) {
            std::fprintf(stderr,
                "[occt-bridge] export_step: path %d failed: %s\n",
                i, local_err);
        }
        handles.push_back(h);
        layer_ids.push_back(paths[i].layer);
    }

    // Phase 2: assemble + export.
    int32_t rc = occt_export_shapes_step(
        handles.data(),
        layer_ids.data(),
        static_cast<int32_t>(handles.size()),
        params,
        output_path,
        diag_out,
        err_buf,
        err_buf_len);

    // Free all handles.
    for (void* h : handles) occt_free_shape(h);

    return rc;
}

} // extern "C"
