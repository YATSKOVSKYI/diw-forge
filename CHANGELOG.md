# Changelog

## 1.0.6 — 2026-12-10

### CAD export
- Filaments stacked on top of each other are exactly parallel in the exported solid. The print path is computed in single precision, so one design coordinate could differ in its last digit between two layers, and stacked legs were tilted against each other by about 1e-7 to 4e-4 rad. Parasolid, ACIS and cadcore treat such legs as parallel, but Open CASCADE 8.0.1 (and therefore FreeCAD) lost one of their two intersection lines and returned open or fragmented solids. Legs that lie on one line in the design are now put onto one common carrier line before the solids are built; no vertex moves by more than 5 µm, which the export checks, and honeycomb nodes where three lines meet are left in place. The fused and the per-filament exports both pass the per-face check of SolidWorks, and volumes change by less than 0.002 %. Environment switches for comparison: `BREP_NO_LINE_SNAP=1` (off), `BREP_DUMP_SNAP=1` (report)
- Regression test `stacked_legs_parallel`

### Paper examples
- `estimate_params`: network estimate of σ_eff/σ_s for structure files, current along x, referred to the centre-line span (Sections 3.5–3.6 of the paper)
- `dump_members`, `dump_native_filaments`, `fil_from_json`: filament centre lines and per-filament solids for the Open CASCADE comparison

## 1.0.3 — 2026-11-26

### Installer
- The Windows installers carry the DIW Forge look: the welcome and finish pages show the lattice render with the mark, the other pages the mark in the header; the MSI uses the same artwork (`docs/brand/installer_art.py`)
- The NSIS installer asks for its language — English, Русский or 中文 — and otherwise follows the system language
- The application itself is unchanged from 1.0.2

## 1.0.2 — 2026-11-25

### CAD export (cadcore 0.2.7)
- New option in the Export tab: **Imprint contacts on the electrodes**. With the plates flush on the cut terminals (gap 0), each plate's contact face is split by the cut faces of the lattice — one face per contact patch — and the shared edges are written with the lattice's own curves. Ansys Maxwell then sees a conformal contact and needs no Imprint step: only materials and boundary conditions are set there
- A plate sized to the part is tangent to the outer filaments; with the imprint on it grows by 1 µm on the touching sides so that every contact lies inside it
- The export status reports the number of contact patches and their area

## 1.0.1 — 2026-11-24

### Conductivity prediction
- A fused filament that crosses its neighbour at an angle θ now receives the share 1 − |cos θ| of the fusion gain: where two filaments cross obliquely, the material they share carries both currents. No constant was added. Against voxel FEM on 18 diamond lattices (filaments at 20–45° to the current) the mean deviation fell from 5.5 % to 2.0 % and the largest from 16.8 % to 6.3 %; orthogonal lattices are unchanged
- The neck of an interlayer contact is limited by its width as well as by its area

### CAD export (cadcore 0.2.6)
- Diamond lattices fuse and trim at any filament angle. At ±25° a diagonal leaves a run of 0.37 mm next to a corner of the box; that one run used to set the bend radius of every elbow of the layer below the filament radius, and the fused solid came out open. Two turns closer together than the filament can follow are now one bend, in the G-code and in the solid alike
- Trimming both terminals no longer loses faces (±40°), and a trim plane passing a few microns from a junction no longer leaves a vertex off its edge (±30°)
- Electrode plates and trim planes share one definition of the part's box and follow the placement: a part placed in the corner or the centre of the bed is exported with its plates on its cut faces (they were half a filament apart)
- A terminal cut through the axis of a wall filament takes 2 s where it could take a minute

### Interface
- The structure card shows the filament diameter in full

## 1.0.0 — 2026-11-22

First public release.

### Lattice generation
- Orthogonal, diamond and honeycomb lattices built as continuous U-meander print paths
- Centred and flush edge fit, linked layer parameters, volumetric target solver with lockable parameters
- G-code import with layer and feature filters; printer-ready G-code export with a motion preview

### Conductivity prediction
- Resistor-network model on the print path, solved on every edit
- Exact decomposition σ_eff/σ_s = φ · S · Ψ, evaluated design changes, topology comparison
- Agreement with FEM within about ±7 % across the three topologies

### CAD and simulation
- Native B-Rep STEP export (cadcore 0.2.5): fused union, trimmed terminals, silver electrodes — a FEM-ready model for ANSYS
- STL, OBJ and faceted STEP mesh export
- Built-in DC conduction FEM (voxel and tetrahedral), ANSYS field results viewer, DIW print playback

### Figures and documentation
- Dimensioned publication figures: SVG, PNG up to 1200 dpi, PowerPoint
- Interface in English, Russian and Chinese
- User guide at https://diw-forge.pages.dev
