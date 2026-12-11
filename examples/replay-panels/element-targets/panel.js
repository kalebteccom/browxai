// Replay panel: the page elements the agent acted on.
//
// One row per action that carried a target (a ref, a selector or a box), in
// the order the agent did them. Rows already played are dimmed, the row at the
// playhead is marked, and a click seeks the replay and opens the target in a
// details pane. The panel reads only the action/call events the manifest
// declared, which the archive already holds masked.
registerPanel({
  id: "element-targets",
  title: "Elements",
  eventTypes: ["action/call"],
  mount(root, api) {
    const calls = api.events("action/call").filter((event) => {
      const target = event.payload && event.payload.target;
      return target && typeof target === "object";
    });

    if (calls.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No action in this artifact targeted an element.";
      root.append(empty);
      return;
    }

    const describe = (target) => target.selector || target.ref || "(box only)";
    const box = (target) => {
      const b = target.bbox;
      if (!Array.isArray(b) || b.length !== 4) return "";
      return b.map((n) => Math.round(Number(n))).join(", ");
    };

    const list = document.createElement("div");
    list.className = "list";
    list.setAttribute("role", "list");
    const details = document.createElement("dl");
    details.className = "details";
    details.tabIndex = 0;
    details.setAttribute("aria-label", "Selected element");
    root.append(list, details);

    const showDetails = (event) => {
      const target = event.payload.target;
      details.replaceChildren();
      const add = (label, value) => {
        if (value === "") return;
        const term = document.createElement("dt");
        term.textContent = label;
        const def = document.createElement("dd");
        def.textContent = value;
        details.append(term, def);
      };
      add("action", String(event.payload.tool || ""));
      add("time", (event.t / 1000).toFixed(2) + " s");
      add("selector", typeof target.selector === "string" ? target.selector : "");
      add("ref", typeof target.ref === "string" ? target.ref : "");
      add("box x, y, w, h", box(target));
    };

    const rows = calls.map((event) => {
      const target = event.payload.target;
      const row = document.createElement("button");
      row.type = "button";
      row.className = "target-row";
      row.setAttribute("role", "listitem");
      // The player moves the playhead to data-t when this row is clicked.
      row.dataset.t = String(Math.round(event.t));

      const time = document.createElement("span");
      time.className = "target-time";
      time.textContent = (event.t / 1000).toFixed(2) + " s";
      const tool = document.createElement("span");
      tool.className = "target-tool";
      tool.textContent = String(event.payload.tool || "");
      const what = document.createElement("span");
      what.className = "target-what";
      what.textContent = describe(target);
      row.append(time, tool, what);

      row.addEventListener("click", () => {
        for (const other of rows) other.removeAttribute("aria-pressed");
        row.setAttribute("aria-pressed", "true");
        showDetails(event);
      });
      list.append(row);
      return row;
    });

    // Called with the playhead on every seek.
    api.onSeek((t) => {
      let latest = null;
      for (const row of rows) {
        const past = Number(row.dataset.t) <= t;
        row.toggleAttribute("data-past", past);
        row.removeAttribute("aria-current");
        if (past) latest = row;
      }
      if (latest) {
        latest.setAttribute("aria-current", "true");
        latest.scrollIntoView({ block: "nearest" });
      }
    });
  },
});
