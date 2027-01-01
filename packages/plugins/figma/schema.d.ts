// Typed SDK overlay for `@browxai/plugin-figma` consumers.
//
// Compose this schema into the host's `BrowxaiClientWithPlugins` helper to
// get autocomplete on every figma.* tool:
//
//   import type { FigmaPluginSchema } from "@browxai/plugin-figma/schema";
//   import type { BrowxaiClientWithPlugins } from "browxai";
//
//   const client = (await createBrowxai({...})) as BrowxaiClientWithPlugins<FigmaPluginSchema>;
//   await client.plugins.figma.get_selection({});

/** What a figma tool resolves to: the tool's own result, a parsed JSON object. */
type FigmaToolResult = Record<string, unknown>;

/** Helper type for parsed `nodes` elements returned by `get_selection`. */
export interface FigmaSceneNode {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FigmaPluginSchema {
  readonly figma: {
    /** Read the current `figma.currentPage.selection` shape. */
    get_selection(args?: Record<string, never>): Promise<FigmaToolResult>;
    /** Read `figma.viewport.center` + `figma.viewport.zoom`. */
    get_viewport(args?: Record<string, never>): Promise<FigmaToolResult>;
    /** Set `figma.currentPage.selection` to the node with `nodeId`. */
    select_node(args: { nodeId: string }): Promise<FigmaToolResult>;
    /** Mutate `node.x += dx; node.y += dy` on the addressed node. */
    move_node(args: { nodeId: string; dx: number; dy: number }): Promise<FigmaToolResult>;
    /** Create a rectangle via `figma.createRectangle()` — returns `{ok, nodeId}`. */
    create_rectangle(args: {
      x: number;
      y: number;
      width: number;
      height: number;
      fillColor?: { r: number; g: number; b: number };
    }): Promise<FigmaToolResult>;
  };
}
