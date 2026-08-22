#!/usr/bin/env python
"""Batch-export solved fields from AEDT projects onto a regular grid.

The `.aedtresults` folder holds the solution in Ansys' own binary format; there
is no way to read it from outside. But AEDT can be driven headlessly, so instead
of asking the user to repeat Field Calculator -> Export -> Grid by hand for every
variant of a study, this script opens each project in batch mode and does it.

The output is exactly the `.fld` the viewer already reads: a regular lattice with
a `Grid Output Min/Max/Size` preamble, vector components, and `Nan` wherever a
grid point misses the body.

Run standalone:

    python aedt_export_grid.py --project C:/study/1.0mm/1.0mm.aedt \\
                               --spacing 0.05 --out C:/study/exports

or point it at a folder and let it find the projects:

    python aedt_export_grid.py --scan C:/study --spacing 0.05

Progress is written to stdout as one JSON object per line, so a caller can
stream it. Human-readable notes go to stderr and never pollute that stream.

Two things it does that a hand-run export usually does not:

* **Sizes the grid to the conductor, not to the air region.** A Maxwell model is
  mostly its Region box; exporting over that spends most of the points, the file
  size and the wall time on air that comes back as `Nan` anyway.
* **Refuses a grid it expects to blow up.** Point count scales as
  (1/spacing)^3, and AEDT runs out of memory well before it tells you why. The
  estimate is printed and the export is skipped unless `--force` is given.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback
from pathlib import Path

# Materials that mark a body as "not the conductor" — used to size the grid to
# what actually carries current rather than to the whole solved region.
NON_CONDUCTOR_HINTS = ("vacuum", "air", "region")

# Beyond this many lattice points AEDT reliably dies rather than reporting an
# error, so the script stops first and says why.
DEFAULT_MAX_POINTS = 120_000_000


def grpc_server_pids(port: int) -> list[int]:
    """PIDs of headless AEDT servers listening on `port`.

    `Desktop.aedt_process_id` reports the launcher, which exits once it has
    spawned the real `-grpcsrv <port> -ng` worker — so releasing the desktop and
    checking that PID says "closed" while the worker keeps running and holding a
    licence. Matching on the port is what actually identifies our session, and
    it can never match an interactive AEDT window: those have no `-grpcsrv`.
    """
    try:
        import subprocess

        ps = (
            "Get-CimInstance Win32_Process -Filter \"Name='ansysedt.exe'\" | "
            "ForEach-Object { \"$($_.ProcessId)|$($_.CommandLine)\" }"
        )
        out = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps],
            capture_output=True,
            text=True,
            timeout=25,
        )
        pids: list[int] = []
        needle = f"-grpcsrv {port}"
        for line in out.stdout.splitlines():
            pid_str, _, cmd = line.partition("|")
            if needle in cmd:
                try:
                    pids.append(int(pid_str.strip()))
                except ValueError:
                    pass
        return pids
    except Exception:
        return []


def pid_alive(pid: int) -> bool:
    try:
        import subprocess

        out = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        return str(pid) in out.stdout
    except Exception:
        return False


def terminate_pid(pid: int) -> bool:
    try:
        import subprocess

        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            capture_output=True,
            text=True,
            timeout=20,
        )
        return not pid_alive(pid)
    except Exception:
        return False


def already_running() -> bool:
    """Is an AEDT desktop already up? Only used to warn — the batch always
    starts its own session either way."""
    try:
        import subprocess

        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq ansysedt.exe", "/NH"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        return "ansysedt.exe" in out.stdout
    except Exception:
        return False


def emit(event: str, **fields) -> None:
    """One JSON object per line on stdout — the machine-readable channel."""
    payload = {"event": event}
    payload.update(fields)
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def note(msg: str) -> None:
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def find_projects(root: Path) -> list[Path]:
    """Every `.aedt` under `root`, three levels deep — the usual shape of a
    parameter study is one folder per variant, each holding its own project."""
    found: list[Path] = []
    for depth in range(4):
        pattern = "/".join(["*"] * depth + ["*.aedt"]) if depth else "*.aedt"
        found.extend(sorted(root.glob(pattern)))
    # A project directory also contains `<name>.aedt.lock`; glob already
    # excludes those by extension, but drop duplicates from overlapping globs.
    seen: set[str] = set()
    unique: list[Path] = []
    for p in found:
        key = str(p).lower()
        if key not in seen:
            seen.add(key)
            unique.append(p)
    return unique


def existing_export(project: Path, out_dir: Path, quantity: str, spacing: float) -> Path | None:
    """An export this run would produce and that is already on disk.

    Checked *before* AEDT is started, not after. The design name is only known
    once the project is open, so the match is by pattern rather than by exact
    name — but that is enough, and it turns "wait ninety seconds for a session
    that then skips everything" into an immediate answer. Waiting minutes to be
    told nothing happened is indistinguishable from the program being broken.
    """
    if not out_dir.is_dir():
        return None
    for cand in sorted(out_dir.glob(f"{project.stem}_*_{quantity}_*.fld")):
        if cand.stat().st_size > 0:
            return cand
    return None


def conductor_bounds(app, margin: float) -> tuple[list[float], list[float], list[str]]:
    """Union bounding box of the solid bodies that are not the air region.

    Returns (lo, hi, names) in model units. Falls back to the full model box if
    no body can be classified, which is always safe — just wasteful.
    """
    lo = [float("inf")] * 3
    hi = [float("-inf")] * 3
    used: list[str] = []

    try:
        names = list(app.modeler.solid_names)
    except Exception:
        names = list(app.modeler.object_names)

    for name in names:
        try:
            obj = app.modeler[name]
            material = (obj.material_name or "").lower()
        except Exception:
            continue
        if any(h in material for h in NON_CONDUCTOR_HINTS):
            continue
        if name.lower().startswith("region"):
            continue
        try:
            bb = [float(v) for v in obj.bounding_box]
        except Exception:
            continue
        if len(bb) != 6:
            continue
        used.append(name)
        for a in range(3):
            lo[a] = min(lo[a], bb[a])
            hi[a] = max(hi[a], bb[a + 3])

    if not used:
        bb = [float(v) for v in app.modeler.get_model_bounding_box()]
        lo, hi = bb[:3], bb[3:]
        note("  no conductor identified by material; falling back to the full model box")

    lo = [v - margin for v in lo]
    hi = [v + margin for v in hi]
    return lo, hi, used


def snap_to_step(lo: list[float], hi: list[float], step: float) -> tuple[list[float], list[float]]:
    """Move the box outward onto whole multiples of the step.

    Keeps the lattice aligned to round coordinates, so re-exporting the same
    model at the same spacing gives byte-identical node positions and two
    variants can be compared cell by cell.
    """
    import math

    out_lo = [math.floor(v / step) * step for v in lo]
    out_hi = [math.ceil(v / step) * step for v in hi]
    return out_lo, out_hi


def export_project(
    project: Path,
    spacing: float,
    quantity: str,
    out_dir: Path,
    margin: float,
    max_points: int,
    force: bool,
    overwrite: bool,
) -> None:
    """Export every solved design of one project.

    The AEDT session is owned by the caller (see `main`), not by this function:
    opening a desktop per project would pay AEDT's startup cost on every
    iteration, and — worse — leaving one behind is what lets the *next* run
    attach to a half-dead session instead of a clean one.
    """
    from ansys.aedt.core import Maxwell3d

    emit("project_start", project=str(project))
    app = None
    try:
        app = Maxwell3d(
            project=str(project),
            # Attach to the batch session `main` opened.
            new_desktop=False,
            close_on_exit=False,
            remove_lock=True,
        )
    except Exception as exc:
        emit("project_error", project=str(project), error=f"{type(exc).__name__}: {exc}")
        return

    try:
        designs = list(app.design_list)
        emit("project_open", project=str(project), designs=designs)

        for design in designs:
            try:
                app.set_active_design(design)
            except Exception as exc:
                emit("design_skip", project=str(project), design=design, reason=str(exc))
                continue

            sweeps = list(app.existing_analysis_sweeps or [])
            if not sweeps:
                emit(
                    "design_skip",
                    project=str(project),
                    design=design,
                    reason="no solved setup — run the analysis before exporting",
                )
                continue
            solution = sweeps[0]

            units = app.modeler.model_units
            lo, hi, bodies = conductor_bounds(app, margin)
            lo, hi = snap_to_step(lo, hi, spacing)
            dims = [int(round((hi[a] - lo[a]) / spacing)) + 1 for a in range(3)]
            points = dims[0] * dims[1] * dims[2]

            emit(
                "design_plan",
                project=str(project),
                design=design,
                solution=solution,
                units=units,
                bodies=bodies,
                grid_min=lo,
                grid_max=hi,
                spacing=spacing,
                dims=dims,
                points=points,
            )

            if points > max_points and not force:
                emit(
                    "design_skip",
                    project=str(project),
                    design=design,
                    reason=(
                        f"{points:,} grid points at {spacing} {units} would very likely "
                        f"exhaust memory in AEDT (limit {max_points:,}). Use a coarser "
                        f"spacing, or --force to try anyway."
                    ),
                )
                continue

            out_dir.mkdir(parents=True, exist_ok=True)
            stem = f"{project.stem}_{design}_{quantity}_{spacing:g}{units}".replace(" ", "_")
            target = out_dir / f"{stem}.fld"
            if target.exists() and not overwrite:
                emit("design_skip", project=str(project), design=design,
                     reason=f"{target.name} already exists (pass --overwrite to replace it)")
                continue

            started = time.time()
            emit("design_export_start", project=str(project), design=design, file=str(target))
            try:
                variations = app.available_variations.nominal_values
            except Exception:
                variations = None

            try:
                app.post.export_field_file_on_grid(
                    quantity=quantity,
                    solution=solution,
                    variations=variations,
                    file_name=str(target),
                    grid_type="Cartesian",
                    grid_start=lo,
                    grid_stop=hi,
                    grid_step=[spacing] * 3,
                    # The viewer reads the three components; a scalar export
                    # would lose direction and with it the streamlines.
                    is_vector=True,
                )
            except Exception as exc:
                emit(
                    "design_error",
                    project=str(project),
                    design=design,
                    error=f"{type(exc).__name__}: {exc}",
                    traceback=traceback.format_exc(limit=4),
                )
                continue

            elapsed = time.time() - started
            if target.exists():
                emit(
                    "design_done",
                    project=str(project),
                    design=design,
                    file=str(target),
                    size=target.stat().st_size,
                    seconds=round(elapsed, 1),
                    points=points,
                )
            else:
                emit(
                    "design_error",
                    project=str(project),
                    design=design,
                    error="AEDT reported success but no file appeared",
                )
    finally:
        if app is not None:
            try:
                app.close_project(save=False)
            except Exception:
                pass
    emit("project_end", project=str(project))


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--project", action="append", default=[], help="an .aedt project (repeatable)")
    ap.add_argument("--scan", help="folder to search for .aedt projects")
    ap.add_argument("--spacing", type=float, required=True, help="grid spacing in model units (usually mm)")
    ap.add_argument("--quantity", default="J", help="field quantity to export (default: J)")
    ap.add_argument("--out", help="output folder (default: beside each project)")
    ap.add_argument("--margin", type=float, default=0.0, help="pad the conductor box by this much")
    ap.add_argument("--version", default=None, help='AEDT version, e.g. "2025.2"')
    ap.add_argument("--graphical", action="store_true", help="show the AEDT window (default: headless)")
    ap.add_argument("--max-points", type=int, default=DEFAULT_MAX_POINTS)
    ap.add_argument("--force", action="store_true", help="export even if the grid looks too large")
    ap.add_argument("--overwrite", action="store_true", help="replace existing .fld files")
    ap.add_argument(
        "--dry-run",
        action="store_true",
        help="list the projects that would be exported and stop, without starting AEDT",
    )
    args = ap.parse_args(argv)

    projects = [Path(p) for p in args.project]
    if args.scan:
        projects.extend(find_projects(Path(args.scan)))
    projects = [p for p in projects if p.suffix.lower() == ".aedt" and p.is_file()]
    if not projects:
        emit("fatal", error="no .aedt projects found")
        return 2

    if args.spacing <= 0:
        emit("fatal", error="spacing must be positive")
        return 2

    try:
        if not args.dry_run:
            import ansys.aedt.core  # noqa: F401
    except ImportError:
        emit(
            "fatal",
            error="PyAEDT is not installed for this interpreter. Install it with: pip install pyaedt",
        )
        return 3

    emit("start", projects=[str(p) for p in projects], spacing=args.spacing, quantity=args.quantity)
    if args.dry_run:
        # Everything past this point costs an AEDT licence seat and minutes of
        # wall time, so the dry run stops here on purpose.
        for project in projects:
            out_dir = Path(args.out) if args.out else project.parent
            emit("project_planned", project=str(project), out_dir=str(out_dir))
        emit("finished", dry_run=True)
        return 0
    # Anything already exported is reported now, and drops out of the run.
    if not args.overwrite:
        remaining: list[Path] = []
        for project in projects:
            out_dir = Path(args.out) if args.out else project.parent
            hit = existing_export(project, out_dir, args.quantity, args.spacing)
            if hit is not None:
                emit(
                    "project_skip",
                    project=str(project),
                    existing=str(hit),
                    size=hit.stat().st_size,
                    reason="already exported - tick Overwrite to redo it",
                )
            else:
                remaining.append(project)
        projects = remaining
        if not projects:
            emit("finished", nothing_to_do=True)
            return 0

    if already_running():
        emit(
            "warning",
            message=(
                "AEDT is already running. This batch starts its own separate session, so it "
                "will occupy a second licence seat and cannot touch projects you have open "
                "interactively. Close them in AEDT first if they are part of this folder."
            ),
        )

    from ansys.aedt.core import Desktop

    desktop = None
    session_pid = None
    session_port = None
    try:
        # A private session, always. Attaching to whatever happens to be running
        # is how a stale desktop from an earlier run turns into
        # "GrpcApiError: ... GetName / project closed!" — the session is there,
        # answers the handshake, and then fails on the first real call.
        emit(
            "session_starting",
            message="starting AEDT - this takes about a minute before anything else happens",
        )
        desktop = Desktop(
            version=args.version,
            non_graphical=not args.graphical,
            new_desktop=True,
            close_on_exit=True,
        )
        # Remember which process we started. Only this one may ever be
        # force-closed below — killing by image name would take down a session
        # the user has open interactively.
        try:
            session_pid = int(desktop.aedt_process_id)
        except Exception:
            session_pid = None
        try:
            session_port = int(desktop.port)
        except Exception:
            session_port = None
        emit(
            "session_open",
            version=str(getattr(desktop, "aedt_version_id", "") or ""),
            pid=session_pid,
            port=session_port,
        )

        for project in projects:
            out_dir = Path(args.out) if args.out else project.parent
            export_project(
                project=project,
                spacing=args.spacing,
                quantity=args.quantity,
                out_dir=out_dir,
                margin=args.margin,
                max_points=args.max_points,
                force=args.force,
                overwrite=args.overwrite,
            )
    finally:
        # Releasing matters more than anything above: a session left behind
        # holds a licence seat and poisons the next run.
        if desktop is not None:
            try:
                desktop.release_desktop(close_projects=True, close_on_exit=True)
            except Exception as exc:
                emit("warning", message=f"could not close the AEDT session cleanly: {exc}")

            # `release_desktop` reports success but does not reliably terminate
            # the process it started: measured here, it stayed up and
            # responding afterwards, and the next run then attaches to it and
            # dies on the first real call. Verify, and finish the job by PID if
            # AEDT is still there.
            time.sleep(3)  # give a graceful exit a moment to land

            # Everything this batch started, by the only marker that is
            # unambiguously ours: the gRPC port. Never match by image name —
            # that would take down an interactive AEDT the user has open.
            leftovers: list[int] = []
            if session_port:
                leftovers = grpc_server_pids(session_port)
            if session_pid and pid_alive(session_pid) and session_pid not in leftovers:
                leftovers.append(session_pid)

            if not leftovers:
                emit("session_closed", pid=session_pid, port=session_port, forced=False, ok=True)
            else:
                forced_ok = all(terminate_pid(pid) for pid in leftovers)
                emit(
                    "session_closed",
                    pid=session_pid,
                    port=session_port,
                    forced=True,
                    killed=leftovers,
                    ok=forced_ok,
                )

    emit("finished")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        emit("cancelled")
        sys.exit(130)
    except Exception as exc:  # a crash must still be machine-readable
        emit("fatal", error=f"{type(exc).__name__}: {exc}", traceback=traceback.format_exc(limit=6))
        sys.exit(1)
