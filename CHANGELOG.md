# Changelog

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
