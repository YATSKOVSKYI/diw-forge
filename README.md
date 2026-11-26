<p align="center">
  <img src="docs/brand/banner.jpg" alt="DIW Forge — design, predict and export direct-ink-written lattice scaffolds" width="100%">
</p>

<p align="center">
  <b>Design, predict and export direct-ink-written lattice scaffolds.</b><br>
  A desktop workbench for researchers who print conductive ceramic lattices — graphene, SiC and other pastes —<br>
  from measured dimensions to exact CAD geometry, conductivity estimates, FEM and publication figures.
</p>

<p align="center">
  <a href="https://github.com/YATSKOVSKYI/diw-forge/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/YATSKOVSKYI/diw-forge?style=flat-square&color=F6B400&label=release"></a>
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows-14161B?style=flat-square">
  <img alt="Rust" src="https://img.shields.io/badge/core-Rust-14161B?style=flat-square&logo=rust">
  <img alt="Tauri" src="https://img.shields.io/badge/app-Tauri%202-14161B?style=flat-square&logo=tauri">
  <img alt="Languages" src="https://img.shields.io/badge/UI-EN%20%C2%B7%20RU%20%C2%B7%20ZH-14161B?style=flat-square">
  <a href="https://diw-forge.pages.dev"><img alt="Docs" src="https://img.shields.io/badge/docs-diw--forge.pages.dev-F6B400?style=flat-square"></a>
  <img alt="License" src="https://img.shields.io/badge/license-MIT-14161B?style=flat-square">
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="https://diw-forge.pages.dev">Documentation</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#citing">Citing</a>
</p>

---

<p align="center">
  <img src="docs/src/assets/shots/en/readme-model.png" alt="DIW Forge main window: an as-printed diamond lattice with its effective conductivity" width="92%">
</p>

## Why DIW Forge

Modelling a direct-ink-written lattice for simulation usually means drawing hundreds of filaments by hand in CAD, waiting minutes for boolean unions that often fail on thin overlaps, and repeating everything when the pitch changes. DIW Forge builds the lattice **from the print path itself** — the same continuous U-meanders the printer lays down — and turns it into an exact, watertight solid in seconds.

- **From measurements to model** — enter *L*, *W*, *d*, *h*<sub>p</sub>, *h*<sub>ℓ</sub> and the layer count; get the toolpath, the solid and its mass properties.
- **Predict before you print** — the effective conductivity σ<sub>eff</sub>/σ<sub>s</sub> updates as you edit, with an explanation of *why*.
- **FEM-ready model for ANSYS** — one fused, watertight STEP solid with flat trimmed terminals and silver electrodes as separate bodies: import it into ANSYS, SpaceClaim or SolidWorks and assign boundary conditions, with no CAD clean-up.
- **Exact geometry** — true cylinders, tori and planes, not a triangle mesh.
- **Ready for the paper** — dimensioned vector figures and parameter tables in the journal's style.

<p align="center">
  <img src="docs/src/assets/shots/en/readme-topologies.png" alt="Orthogonal, diamond and honeycomb lattices rebuilt from measured specimens" width="100%">
  <br><sub>Three printed graphene/SiC lattices rebuilt from their measured dimensions (12 layers, <i>d</i> = 0.55 mm).</sub>
</p>

## Features

### Lattice generator
- **Orthogonal, diamond (±45° by default, any filament angle) and honeycomb** topologies, each layer one continuous meander as it is actually printed.
- **Edge fit** — *centred* (keep the pitch) or *flush* (outer filaments on the boundary on all four sides).
- Linked layer parameters: *H* = (*N* − 1)·*h*<sub>ℓ</sub> + *d*; U-turn placement, alternating orientation and direction, clean layer starts.
- **Volumetric target design** — solve for spacing, diameter, size or layer count to hit a target volume, with lockable parameters.
- G-code import with layer and feature filters, and **printer-ready G-code export** with a motion-by-motion preview.

### Effective conductivity, live
- Resistor-network model on the print-path centre lines, solved on every edit.
- Exact decomposition **σ<sub>eff</sub>/σ<sub>s</sub> = φ · S · Ψ** — volume fraction, path-shape factor *S* = *U*/τ² and interlayer coupling Ψ = *K*<sub>f</sub>·β — so you see which parameter limits conduction.
- Evaluated design changes (pitch, layer height, topology), each solved by the same model, with the constraints they violate.
- Within **6 %** of ANSYS Maxwell for orthogonal and diamond lattices, so candidate designs can be ranked before a FEM model is built. For honeycombs (currently about 12 % low), other filament diameters or angles below 20° the estimate is only indicative; the conductivity reported for a design should always come from FEM.

### CAD export
- **Native B-Rep STEP** (AP214) from [cadcore](https://crates.io/crates/cadcore), a boolean kernel written in Rust for these geometries — no OpenCascade.
- **Fused union** of all filaments into one watertight solid, **trimmed terminals** with flat contact faces, and **silver electrodes** as separate bodies.
- **Imprinted contacts** — optionally, each electrode's contact face is split along the lattice's cut faces, so ANSYS Maxwell meshes the contact conformally without an Imprint step.
- Opens cleanly in SolidWorks, SpaceClaim, FreeCAD and ANSYS; STL, OBJ and faceted STEP for meshes.

| Fuse + trim, 15 × 15 mm, 12 layers | DIW Forge | SolidWorks | SpaceClaim | FreeCAD 1.1 |
|---|---:|---:|---:|---|
| Orthogonal | **2.5 s** | 14.6 s | 208 s | no single solid |
| Diamond | **2.9 s** | 19.7 s | 321 s | no single solid |
| Honeycomb | **7.8 s** | 107 s | 362 s | no single solid |

<sub>Time to a written STEP solid on the same workstation; volumes agree to 0.1 mm³. DIW Forge 1.0.3 (cadcore 0.2.7): mean of three runs; SolidWorks and SpaceClaim: one run each.</sub>

### Simulation
- Built-in **DC conduction FEM** (voxel-hex or tetrahedral mesh): resistance, total current, σ<sub>eff</sub>, potential and current-density fields, streamlines and cut planes.
- **ANSYS results viewer** for Maxwell DC Conduction field exports: arrows, streamlines and slices on the native export grid, with charge-conservation checks — nothing interpolated into air.
- **DIW print playback** with an animated syringe to check move order and travel before printing.

### Publication figures
- Top, front, isometric, layer-by-layer, assembly sequence, boundary-condition and current-field figures with *L*, *W*, *h*<sub>p</sub>, *H*, *h*<sub>ℓ</sub>, *d* dimensions.
- One consistent publication look; export to **editable SVG**, transparent **PNG** up to 1200 dpi, or **PowerPoint** with native shapes.
- Parameter tables for all structures of a project, copied as TSV or Markdown.

<p align="center">
  <img src="docs/src/assets/shots/en/readme-figure-gallery.png" alt="Figures exported from DIW Forge: dimensioned top and front views, boundary conditions, and the model-preparation sequence" width="100%">
  <br><sub>Figures of the as-printed diamond lattice, exported as they come out of the Figures tab.</sub>
</p>

<table>
  <tr>
    <td width="50%"><img src="docs/src/assets/shots/en/readme-fem.png" alt="FEM tab: electric potential in the diamond lattice between two silver electrodes"></td>
    <td width="50%"><img src="docs/src/assets/shots/en/readme-figures.png" alt="Figures tab: boundary-condition figure with electrodes, air region and insulation"></td>
  </tr>
  <tr>
    <td align="center"><sub>Built-in DC conduction FEM: potential between the silver electrodes</sub></td>
    <td align="center"><sub>Boundary-condition figure for the paper, exported as editable SVG</sub></td>
  </tr>
</table>

## Getting started

### Install
Download the Windows 10/11 (x64) installer from the [latest release](https://github.com/YATSKOVSKYI/diw-forge/releases/latest): `DIW-Forge_<version>_x64-setup.exe`, or the `.msi` for managed installs; checksums are in `SHA256SUMS.txt`. The installer is not code-signed, so Windows SmartScreen may ask you to confirm (**More info → Run anyway**). On macOS and Linux, build from source — the app is cross-platform Tauri, but those builds are not yet tested.

### Build from source
Requirements: [Rust](https://rustup.rs) (stable), [Node.js](https://nodejs.org) 20+, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```bash
git clone https://github.com/YATSKOVSKYI/diw-forge.git
cd diw-forge/tauri-app
npm install
npx tauri dev      # run in development
npx tauri build    # build an installer
```

### Your first scaffold
1. Open **Build**, keep **Orthogonal Grid**, and set *L*, *W*, *d* and *h*<sub>p</sub>.
2. Click **Generate**.
3. Open **Export**, turn on **Combine filaments (union)** and click **Export B-Rep STEP**.

The full walk-through, with screenshots, is in the [documentation](https://diw-forge.pages.dev/start/first-scaffold/). Sample toolpaths to open are in [`examples/gcode`](examples/gcode).

## Documentation

The user guide covers every tab of the app in **English, Russian and Chinese**:

**[diw-forge.pages.dev](https://diw-forge.pages.dev)** · [Русский](https://diw-forge.pages.dev/ru/) · [简体中文](https://diw-forge.pages.dev/zh/)

Its sources are in [`docs/`](docs/); to run it locally:

```bash
cd docs
npm install
npm run dev        # http://127.0.0.1:4321
```

All screenshots in the guide are generated from the app by `npm run shots`, so they always match the current interface in every language.

## How it works

```
 measured dimensions ──► scaffold-gen ──► print path (continuous U-meanders)
                                             │
              ┌──────────────────────────────┼──────────────────────────────┐
              ▼                              ▼                              ▼
     conduction model               brep + cadcore                    gcode export
   σeff/σs = φ·S·Ψ, live      cylinders · tori · planes,          printer profile,
                               fuse → trim → electrodes            motion preview
                                             │
                                             ▼
                              STEP ──► SolidWorks / SpaceClaim / ANSYS
```

| Crate | Role |
|---|---|
| `crates/scaffold-gen` | Lattice generator and the effective-conductivity model |
| `crates/brep` | Exact B-Rep construction and STEP export on top of `cadcore` |
| `crates/fem-solver` | Voxel and tetrahedral DC conduction solver |
| `crates/gcode-parser` | G-code import |
| `crates/mesh-gen`, `crates/mesh-export` | Tube meshes, STL / OBJ / faceted STEP |
| `tauri-app` | Desktop app: React + Three.js front end, Tauri 2 back end |
| `docs` | User guide (Starlight) and brand assets |
| `examples/gcode` | Sample toolpaths |

## Citing

If DIW Forge helps your research, please cite it. Machine-readable metadata is in [`CITATION.cff`](CITATION.cff); GitHub shows a **Cite this repository** button for it.

## Contributing

Bug reports and feature requests are welcome in [Issues](../../issues). When reporting a geometry or export problem, attach the project file (**File → Save As**) and the exported STEP if possible.

## Author

**Dmytro Yatskovskyi** — [@YATSKOVSKYI](https://github.com/YATSKOVSKYI)

## License

DIW Forge is released under the [MIT License](LICENSE).
