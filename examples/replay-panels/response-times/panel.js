// Example replay panel: one row per response, on the replay clock.
//
// The player calls mount() once with a container and an api. The script has no
// network, no storage and no access to the player page. It reads the events the
// manifest declared and draws into the container.
registerPanel({
  id: "response-times",
  title: "Responses",
  eventTypes: ["net/response"],
  mount(root, api) {
    const responses = api.events("net/response");
    if (responses.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No responses in this artifact.";
      root.append(empty);
      return;
    }

    const rows = responses.map((event) => {
      const response = (event.payload && event.payload.response) || {};
      const row = document.createElement("button");
      row.type = "button";
      row.className = "response-row";
      // A click on any element with data-t moves the playhead to that time.
      row.dataset.t = String(Math.round(event.t));

      const time = document.createElement("span");
      time.className = "response-time";
      time.textContent = (event.t / 1000).toFixed(2) + " s";

      const status = document.createElement("span");
      status.className = "response-status";
      status.textContent = typeof response.status === "number" ? String(response.status) : "-";

      const url = document.createElement("span");
      url.className = "response-url";
      url.textContent = typeof response.url === "string" ? response.url : "(no url)";

      row.append(time, status, url);
      root.append(row);
      return row;
    });

    // Called with the playhead on every seek: dim the rows already played.
    api.onSeek((t) => {
      for (const row of rows) row.toggleAttribute("data-past", Number(row.dataset.t) <= t);
    });
  },
});
