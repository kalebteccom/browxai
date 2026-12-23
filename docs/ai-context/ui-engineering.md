# UI engineering standard

browxai follows the Kalebtec UI engineering standard. This page holds the rules as they apply here, with the same ids, so an id means the same check in every product. `docs/ui-rules.md` adds the site's own look, layout and copy rules.

Surfaces covered: the docs site (`website/`), the replay player and its panels (`src/replay/player/`, `examples/replay-panels/`), the in-page `await_human` control (`src/helper/human-control-*.ts`), the string catalogs (`src/i18n/`), the macOS app (`macos/launcher/`) and the Windows app (`windows/Browxai.App/`). The live view sends frames to the host's own UI and draws nothing in this repository. The capability testbed's pages are test fixtures and are out of scope.

## Text

- **U1.1** Delete every word the person can act without.
- **U1.2** One customer term per concept on every surface. No code symbols or internal ids. The background process is the "service" (first mention: "background service"), never "daemon". A permission is "Allowed" or "Not allowed".
- **U1.3** Secondary explanations go in a tooltip.
- **U1.4** Each fact appears once per screen.
- **U1.5** One label per input. Text below an input is for a validation error.
- **U1.6** Plain, literal copy. No slogans and no contrast phrasing.
- **U1.7** A button names its action.
- **U1.8** No eyebrow labels, `01` numbering or capitals for emphasis.
- **U1.9** Adjacent facts are separated by space or columns, never by a middot or a pipe.

## Restraint

- **U2.1** Keep each screen as small as the task allows.
- **U2.2** No decorative counts, timestamps or tiles.
- **U2.3** As few borders as possible, and never a bordered box inside a bordered box. On Windows, a row inside a section card uses `SettingsUiHelpers.MakeFlatRow`.
- **U2.4** No coloured left edge as an accent. An inset shadow on the left counts.
- **U2.5** A badge marks an exception. Default and neutral states have none.
- **U2.6** Colour carries meaning: status, error, selection, primary action.
- **U2.7** No glow, decorative gradient, pulsing dot or decorative icon. The hatching on the replay timeline marks idle time and unclosed spans, so it stays.
- **U2.8** No sparkle icons.
- **U2.9** Hide a section that does not apply. An empty state has an action only when the person can add the data.

## Layout

- **U3.1** Related items sit close, groups sit apart.
- **U3.2** A control sits beside what it changes.
- **U3.3** Primary content is above the fold at 1280 x 800 and 1440 x 900, and works at 390 px.
- **U3.4** One dominant element per view.
- **U3.5** Use the container's width before wrapping or cutting text.
- **U3.6** Sibling controls share a baseline and a height.
- **U3.7** Nothing shifts between loading, hover and selected states. Font weight stays the same in every state.

## Behaviour

- **U4.1** The whole row is the target, by pointer and by keyboard, and it looks interactive before hover.
- **U4.2** Summary first. A long list is capped and says what it left out.
- **U4.3** One loading state that matches the final layout, with no empty state before data arrives.
- **U4.4** At most one filled primary button per view.
- **U4.5** No modal opens from a modal.
- **U4.6** Tabs, filters and sort order live in the URL where the surface has one.

## Consistency and clean-up

- **U5.1** Reuse the shared primitive, and change all its sibling views together. In the macOS app, `status-popover.swift` holds them for the popover, the companion window and the setup wizard: `makeGroupedCard`, `makeDetailRow`, `makeNoticeRow`, `makeSnippetCard` and `runChangeConfirmation`. In the replay player, `panels/panel-list.ts` is the list with a filter and a details pane, and `dom.ts` holds the row keys and formats.
- **U5.2** One clear visual anchor per page.
- **U5.3** Official logos for brands and integrations where they help scanning.
- **U5.4** Monospace is for literal machine text. Menus use the body font.
- **U5.5** Line charts have straight segments and square marks, and a lone point is visible.
- **U6.1** A large redesign starts with about three different layouts and a recorded choice.
- **U6.2** Study an established product before inventing an interaction.
- **U6.3** Critique the rendered screen and delete once more before review.
- **U6.4** A replaced view leaves in the same change, with its model, styles and strings.

## Guard

`node scripts/check-design-rules.mjs` runs in the gate. The rows below come from `scripts/ui-craft-rules.mjs` and cover every surface listed above.

| Finding          | Rule | Detects                                                                       |
| ---------------- | ---- | ----------------------------------------------------------------------------- |
| `sparkle-icon`   | U2.8 | a sparkles icon                                                               |
| `left-accent`    | U2.4 | a thick `border-left`, a left inset shadow, a one-sided XAML border           |
| `endless-motion` | U2.7 | a pulse, a ping or an infinite animation                                      |
| `weight-shift`   | U3.7 | a font weight set in a hover, focus or selected rule                          |
| `separator-join` | U1.9 | text joined with a middot, bullet or pipe                                     |
| `generic-button` | U1.7 | a button labelled only `Submit` or `Confirm`                                  |
| `all-caps-label` | U1.8 | a section title or catalog string in capitals, or `uppercase` in a stylesheet |

For a reviewed exception, put `ui-craft-ok` and the reason in a comment on the same line. Everything else in the standard is checked by reading, so go through the ids above for each surface a change touches.
