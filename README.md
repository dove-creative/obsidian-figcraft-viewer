# FigCraft Viewer

> [!IMPORTANT]
> FigCraft Viewer is now [Craft Design Viewer](https://community.obsidian.md/plugins/craft-design-viewer), which also opens VectorCraft files. This plugin gets no more updates.
>
> To move, turn FigCraft Viewer off, then install and turn on Craft Design Viewer. Your existing embeds keep working. If you had changed the plugin settings, set them again there.

View [FigCraft](https://github.com/storytold/figcraft) design files (`.figcraft`) in Obsidian, and embed whole designs, single frames, or just the area you select in your notes.

![A note with two embedded areas of a design](images/embed.png)

This is an unofficial plugin. It is not made, sponsored, or endorsed by the FigCraft developers.

## Requirements

- Obsidian on desktop.
- FigCraft, installed on the same computer. The plugin draws designs with the `figcraft-cli` program that comes with it, so they look the same as in FigCraft.

On Windows, the plugin finds `figcraft-cli` in FigCraft's default install folders. Elsewhere it looks in your `PATH`; if it isn't there, enter its location in the plugin settings. Without it, you only see the small preview saved in the file.

The plugin has been tested on Windows. macOS and Linux are untested, so reports are welcome.

## View a design

Select a `.figcraft` file in the file explorer.

![The viewer, with an area being selected](images/viewer.png)

| To | Do this |
|---|---|
| Zoom | Turn the mouse wheel, pinch, or use the **+** and **−** buttons |
| Move | Drag |
| Switch page or frame | Use the list at the top left |
| Embed part of the design | Select the crop button, drag over an area, then paste the link in a note |
| Edit the design | Select **Open in FigCraft** |

If you prefer the wheel to scroll, turn off **Zoom with the mouse wheel** in the plugin settings. Ctrl/Cmd+wheel then zooms.

## Embed a design

| Write | To show |
|---|---|
| `![[App.figcraft]]` | The first page, or its frame if it has only one |
| `![[App.figcraft#Home]]` | The frame, page, or layer named Home |
| `![[App.figcraft#Home\|400]]` | The same, 400 pixels wide |
| `![[App.figcraft#id=3&rect=40,120,300,200]]` | An area. Copy this link from the viewer |

Open viewers and notes update when you save the file in FigCraft. Areas are saved as coordinates, so select an area again if you move its contents.

## What the plugin accesses

- **It runs a program outside Obsidian:** `figcraft-cli`, only to read and draw your `.figcraft` files. Your design files are never changed.
- **It writes files outside your vault:** drawn images are kept in a folder named `obsidian-figcraft-viewer` in your system's temporary folder, so designs open faster. Images older than 7 days are deleted when the plugin starts.
- **It doesn't use the network**, and collects no data.

Embedding relies on an Obsidian feature that isn't part of its public API. If an Obsidian update breaks it, the viewer keeps working.

## Install manually

Copy `main.js`, `manifest.json`, and `styles.css` from the latest release to `<your vault>/.obsidian/plugins/figcraft-viewer/`, restart Obsidian, then turn on **FigCraft Viewer** under **Settings → Community plugins**.

## Build and verify

The source is `src/main.js`. `npm run build` copies it to `main.js`; there are no dependencies to install.

Releases are built on GitHub from this repository and signed. To check that a file you downloaded came from here, use the GitHub CLI:

```sh
gh attestation verify main.js --repo dove-creative/obsidian-figcraft-viewer
```

This works for version 1.0.1 and later.

## License

[MIT](LICENSE). The plugin contains no FigCraft code. FigCraft is a separate program with its own license.
