(function () {
  const sq = (window.sqOverlay = window.sqOverlay || {});
  const cfg = sq.config;
  const VERSION = browser.runtime.getManifest().version;

  function isSupportedPath() {
    const p = location.pathname;
    return (
      p.includes("/plan") ||
      /\/(smart)?tour\/e?\d+(\/edit)?\/?$/.test(p) ||
      p.includes("/discover")
    );
  }

  let pageReady = false;
  let refreshInFlight = false;
  let refreshQueued = false;
  let lastRenderMsg = null;

  function injectPageScript(path) {
    const script = document.createElement("script");
    script.src = browser.runtime.getURL(path);
    (document.head || document.documentElement).appendChild(script);
  }

  function injectPageScripts() {
    injectPageScript("page/komoot-hook.js");
    injectPageScript("page/renderer.js");
    injectPageScript("page/panel.js");
  }

  function sendToPage(msg) {
    window.postMessage(Object.assign({ source: "sq-overlay-cs" }, msg), "*");
  }

  function loadTiles(users) {
    const tiles = {};
    const ubers = {};
    const tasks = users.map(function (u) {
      return sq.throttle.defaultQueue
        .add(function () {
          return sq.cache.getValid(u.uid).then(function (cached) {
            if (cached) return cached;
            return sq.fetcher.fetchUserTiles(u.uid).then(function (result) {
              return sq.cache
                .put(u.uid, result.raw, result.geojson)
                .then(function () {
                  return { raw: result.raw, geojson: result.geojson };
                });
            });
          });
        })
        .then(function (data) {
          tiles[u.uid] = {
            14: Array.from(data.raw[14]),
            17: Array.from(data.raw[17]),
          };
        })
        .catch(function (err) {
          console.warn(
            "[sq-overlay] failed to load tiles for " + u.uid + ": " + (err && err.message)
          );
        });
    });
    return Promise.all(tasks).then(function () {
      for (const uid of Object.keys(tiles)) {
        const uber = sq.ubersquadrat.maxSquare(tiles[uid][14]);
        // A 1x1 "ubersquadrat" is just a squadrat, already drawn as a tile.
        if (uber && uber.size >= 2) ubers[uid] = uber;
      }
      return { tiles: tiles, ubers: ubers };
    });
  }

  // Signatures splitting the rendered state by what a change actually costs:
  // the uid list decides which layers and sources exist, color and `enabled`
  // are paint/layout properties, and `name` only ever reaches the panel.
  function uidSig(users) {
    return (users || [])
      .map(function (u) {
        return u.uid;
      })
      .join(",");
  }

  function paintSig(users) {
    return (users || [])
      .map(function (u) {
        return u.uid + "|" + (u.color || "") + "|" + (u.enabled ? 1 : 0);
      })
      .join(",");
  }

  function labelSig(users) {
    return (users || [])
      .map(function (u) {
        return u.uid + "|" + (u.name || "");
      })
      .join(",");
  }

  function hasTilesFor(tiles, users) {
    return (users || []).every(function (u) {
      return !!(tiles || {})[u.uid];
    });
  }

  function doRefresh() {
    if (refreshInFlight) {
      refreshQueued = true;
      return Promise.resolve();
    }
    refreshInFlight = true;
    return sq.storage
      .getUsers()
      .then(function (users) {
        // A user edit can reach us twice (our own .then(refresh) plus
        // storage.onChanged, whose same-context delivery is inconsistent across
        // browsers). Comparing signatures makes the second arrival a no-op
        // instead of a second full refetch + geometry rebuild.
        const prev = lastRenderMsg;
        if (prev && prev.uidSig === uidSig(users)) {
          const unchanged =
            prev.paintSig === paintSig(users) && prev.labelSig === labelSig(users);
          if (unchanged) return;
          if (hasTilesFor(prev.tiles, users)) {
            // Only color, visibility or a label moved. None of these change the
            // geometry, so skip the refetch and the rebuild; the page repaints
            // the affected layers and refreshes the panel.
            prev.users = users;
            prev.paintSig = paintSig(users);
            prev.labelSig = labelSig(users);
            if (pageReady) sendToPage({ type: "SQ_UPDATE_USERS", users: users });
            return;
          }
          // A user still has no tiles (earlier fetch failed) — fall through and
          // retry rather than leaving them permanently invisible.
        }
        return loadTiles(users).then(function (loaded) {
          lastRenderMsg = {
            type: "SQ_RENDER",
            users: users,
            tiles: loaded.tiles,
            ubers: loaded.ubers,
            uidSig: uidSig(users),
            paintSig: paintSig(users),
            labelSig: labelSig(users),
          };
          if (pageReady) sendToPage(lastRenderMsg);
        });
      })
      .catch(function (err) {
        console.warn("[sq-overlay] refresh failed: " + (err && err.message));
      })
      .then(function () {
        refreshInFlight = false;
        if (refreshQueued) {
          refreshQueued = false;
          return doRefresh();
        }
      });
  }

  function refresh() {
    return doRefresh();
  }

  // ---- page -> content bridge ----
  // Handlers persist to storage and then refresh. storage.onChanged may also
  // fire for the same write; doRefresh() dedupes by signature, so keeping both
  // triggers is safe and works regardless of same-context event delivery.
  window.addEventListener("message", function (e) {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== "sq-overlay-page") return;

    switch (d.type) {
      case "SQ_PAGE_READY":
        pageReady = true;
        if (lastRenderMsg) sendToPage(lastRenderMsg);
        else refresh();
        break;
      case "SQ_ADD_USER":
        sq.storage
          .addUser(String(d.uid || "").trim(), (d.name || "").trim() || null)
          .then(refresh)
          .catch(function (err) {
            console.warn("[sq-overlay] add user failed: " + err.message);
            sendToPage({ type: "SQ_STATUS", message: "Invalid UID" });
          });
        break;
      case "SQ_REMOVE_USER":
        sq.storage.removeUser(d.uid).then(function () {
          sq.cache.remove(d.uid);
          return refresh();
        });
        break;
      case "SQ_SET_ENABLED":
        sq.storage.patchUser(d.uid, { enabled: !!d.enabled }).then(refresh);
        break;
      case "SQ_SET_NAME":
        sq.storage.patchUser(d.uid, { name: String(d.name || "").trim() || d.uid.slice(0, 6) }).then(refresh);
        break;
      case "SQ_SET_COLOR":
        if (/^#[0-9a-fA-F]{6}$/.test(d.color)) {
          sq.storage.patchUser(d.uid, { color: d.color }).then(refresh);
        }
        break;
    }
  });

  // ---- external changes (popup edits, cache bust) ----
  browser.storage.onChanged.addListener(function (changes, area) {
    if (area !== "local") return;
    if (changes[cfg.usersKey]) {
      refresh();
    }
    if (changes[cfg.cacheBustKey]) {
      // Drop the rendered state so doRefresh() cannot short-circuit on an
      // unchanged signature and silently reuse the tiles we just discarded.
      lastRenderMsg = null;
      sq.cache.clearAll().then(refresh);
    }
  });

  console.log("[sq-overlay] v" + VERSION + " content script loaded");
  if (isSupportedPath()) injectPageScripts();
  else console.log("[sq-overlay] not a plan/tour/discover page, skipping injection");
})();
