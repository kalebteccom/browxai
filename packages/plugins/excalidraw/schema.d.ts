// Typed SDK overlay for `@browxai/plugin-excalidraw` consumers.
//
// Compose this schema into the host's `BrowxaiClientWithPlugins` helper to
// get autocomplete on every excalidraw.* tool:
//
//   import type { ExcalidrawPluginSchema } from "@browxai/plugin-excalidraw/schema";
//   import type { BrowxaiClientWithPlugins } from "browxai";
//
//   const client = (await createBrowxai({...})) as BrowxaiClientWithPlugins<ExcalidrawPluginSchema>;
//   await client.plugins.excalidraw.get_scene_state({});

/** What an excalidraw tool resolves to: the tool's own result, a parsed JSON object. */
type ExcalidrawToolResult = Record<string, unknown>;

/** Helper type for parsed `elements` items returned by `get_scene_state`. */
export interface ExcalidrawElement {
  readonly id: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Helper type for the parsed `appState` object returned by `get_scene_state`. */
export interface ExcalidrawAppState {
  readonly viewBackgroundColor?: string;
  readonly viewModeEnabled: boolean;
  readonly zoom?: { value: number } | number;
}

export interface ExcalidrawPluginSchema {
  readonly excalidraw: {
    /** Read scene elements + app state — `{ok, elements:[...], appState:{...}}`. */
    get_scene_state(args?: Record<string, never>): Promise<ExcalidrawToolResult>;
    /** Derive viewport from `appState.scrollX/Y/zoom` — `{ok, scrollX, scrollY, zoom}`. */
    get_viewport(args?: Record<string, never>): Promise<ExcalidrawToolResult>;
    /** Append an element via `excalidrawAPI.updateScene({elements:[...existing, new]})`. */
    add_element(args: {
      type: string;
      x: number;
      y: number;
      width: number;
      height: number;
      id?: string;
      [key: string]: unknown;
    }): Promise<ExcalidrawToolResult>;
    /** Remove an element by id via `excalidrawAPI.updateScene`. */
    delete_element(args: { elementId: string }): Promise<ExcalidrawToolResult>;
    /** Set `appState.scrollX/Y` via `excalidrawAPI.updateScene`. */
    set_scroll(args: { scrollX: number; scrollY: number }): Promise<ExcalidrawToolResult>;
  };
}
