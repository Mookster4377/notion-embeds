// Pook TV scheduling and commercial-break logic.
// Plain functions with no page dependencies, so they can be tested on their own.
(function (root) {
  const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

  // ---- Small helpers ----
  function norm(s) { return typeof s === "string" ? s.trim().toLowerCase() : ""; }

  function hashString(s) {
    let h = 2166136261;
    for (const ch of String(s)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  // Repeatable random numbers: the same seed always gives the same sequence,
  // so live TV picks the same commercials no matter when you tune in.
  function seededRandom(seed) {
    let a = typeof seed === "number" ? seed : hashString(seed);
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffle(list, rand) {
    const out = list.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  // "07:30" -> 450 (minutes after midnight). Returns null if it isn't a valid time.
  function parseTime(str) {
    const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(String(str || ""));
    if (!m) return null;
    const h = Number(m[1]), min = Number(m[2]);
    if (h > 23 || min > 59) return null;
    return h * 60 + min;
  }

  // "days": ["mon", "fri"], "weekdays", "weekends" or "everyday". Missing = every day.
  function parseDays(days) {
    if (days == null) return null;
    const list = Array.isArray(days) ? days : [days];
    const set = new Set();
    for (const d of list) {
      const n = norm(d);
      if (n === "everyday" || n === "daily" || n === "all") return null;
      if (n === "weekdays") [1, 2, 3, 4, 5].forEach(x => set.add(x));
      else if (n === "weekends") [0, 6].forEach(x => set.add(x));
      else {
        const i = DAY_NAMES.indexOf(n.slice(0, 3));
        if (i >= 0) set.add(i);
      }
    }
    return set.size ? set : null;
  }

  function validSlots(schedule) {
    return (Array.isArray(schedule) ? schedule : [])
      .map((s, i) => ({ slot: s, minutes: parseTime(s && s.time), days: parseDays(s && s.days), order: i }))
      .filter(s => s.minutes !== null && (s.slot.title || s.slot.folder));
  }

  // Every slot start between `fromDay` and `toDay` days from `now`, sorted by time.
  function slotInstances(schedule, now, fromDay, toDay) {
    const slots = validSlots(schedule);
    const out = [];
    for (let d = fromDay; d <= toDay; d++) {
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + d);
      for (const s of slots) {
        if (s.days && !s.days.has(day.getDay())) continue;
        const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(),
          Math.floor(s.minutes / 60), s.minutes % 60);
        out.push({ slot: s.slot, start, order: s.order });
      }
    }
    out.sort((a, b) => a.start - b.start || a.order - b.order);
    return out;
  }

  // What is on right now: { slot, start, end, next } or null if nothing has started.
  // `end`/`next` describe the following slot (null if there isn't one in the next week).
  function findCurrentSlot(schedule, now) {
    const list = slotInstances(schedule, now, -7, 8);
    let cur = -1;
    for (let i = 0; i < list.length; i++) {
      if (list[i].start <= now) cur = i; else break;
    }
    if (cur < 0) return null;
    const following = list.slice(cur + 1).find(x => x.start > list[cur].start) || null;
    return {
      slot: list[cur].slot,
      start: list[cur].start,
      end: following ? following.start : null,
      next: following ? following.slot : null,
    };
  }

  // Today's slots in time order, for showing in the guide.
  function todaysSlots(schedule, now) {
    return slotInstances(schedule, now, 0, 0);
  }

  // Which videos a schedule slot plays. Looks in shows and movies (not commercials).
  function resolveSlotItems(slot, channel, rand) {
    const programs = [...(channel.shows || []), ...(channel.movies || [])];
    let items = [];
    if (slot.title) {
      const match = programs.find(e => norm(e.title) === norm(slot.title));
      items = match ? [match] : [];
    } else if (slot.folder) {
      items = programs.filter(e => norm(e.folder) === norm(slot.folder));
    }
    if (slot.shuffle) items = shuffle(items, rand || Math.random);
    return items;
  }

  // "youtube": a playlist or video link, or just its ID.
  // Returns { list } for a playlist, { video } for one video, or null if it isn't recognised.
  function parseYouTube(value) {
    const v = String(value || "").trim();
    if (!v) return null;
    if (/^https?:\/\//i.test(v)) {
      let u;
      try { u = new URL(v); } catch { return null; }
      const host = u.hostname.replace(/^www\.|^m\.|^music\./, "");
      const list = u.searchParams.get("list");
      if (host === "youtu.be") {
        const id = u.pathname.slice(1).split("/")[0];
        return id ? { video: id } : (list ? { list } : null);
      }
      if (host !== "youtube.com" && host !== "youtube-nocookie.com") return null;
      if (u.pathname === "/playlist" && list) return { list };
      const vid = u.searchParams.get("v") ||
        (/^\/(embed|shorts|live)\/([\w-]{11})/.exec(u.pathname) || [])[2];
      if (vid) return { video: vid };
      return list ? { list } : null;
    }
    if (/^[\w-]{11}$/.test(v)) return { video: v };
    if (/^(PL|UU|OL|RD|FL|LL)[\w-]{8,}$/.test(v)) return { list: v };
    return null;
  }

  function isYouTube(entry) { return !!(entry && entry.youtube); }
  // The video ID of a YouTube commercial (one video, not a playlist), or "".
  function adYouTubeId(entry) { const y = isYouTube(entry) && parseYouTube(entry.youtube); return (y && y.video) || ""; }

  // "tiktok": a TikTok video link (https://www.tiktok.com/@user/video/7556340985001676062)
  // or just the long number. Returns { id }, { short: true } for vm./vt.tiktok.com links
  // (those can't be read from a web page), or null if it isn't recognised.
  function parseTikTok(value) {
    const v = String(value || "").trim();
    if (!v) return null;
    if (/^\d{15,25}$/.test(v)) return { id: v };
    let u;
    try { u = new URL(v); } catch { return null; }
    const host = u.hostname.replace(/^www\.|^m\./, "");
    if (host === "vm.tiktok.com" || host === "vt.tiktok.com" || (host === "tiktok.com" && /^\/t\//.test(u.pathname))) {
      return { short: true };
    }
    if (host !== "tiktok.com") return null;
    const m = /\/(?:video|photo|player\/v1|embed\/v2|embed)\/(\d{15,25})/.exec(u.pathname);
    return m ? { id: m[1] } : null;
  }

  function isTikTok(entry) { return !!(entry && entry.tiktok); }
  // The video ID of a TikTok entry that can be used as a commercial, or "".
  function adTikTokId(entry) { const t = isTikTok(entry) && parseTikTok(entry.tiktok); return (t && t.id) || ""; }

  // YouTube and TikTok play from the internet; everything else is a video file.
  function isOnline(entry) { return isYouTube(entry) || isTikTok(entry); }

  // "Stills" stay on screen for a set time: a title card
  // { "card": "Big text", "sub": "Small text", "seconds": 6 } or a picture
  // { "src": "ad.png", "seconds": 8 } (any image, GIFs included).
  const IMAGE_RE = /\.(png|jpe?g|gif|webp|avif|svg)(\?|#|$)/i;
  function isCard(entry) { return !!(entry && entry.card != null && entry.card !== ""); }
  function isImage(entry) {
    return !!(entry && !isOnline(entry) && entry.src && (entry.image === true || IMAGE_RE.test(entry.src)));
  }
  function isStill(entry) { return isCard(entry) || isImage(entry); }
  function stillSeconds(entry) {
    const s = Number(entry && entry.seconds);
    return s > 0 ? s : isCard(entry) ? 6 : 8;
  }

  // Channel files from the older Pook TV player use a few different names.
  // This turns them into ShlawgTV's format; ShlawgTV channel files pass through unchanged.
  //   breakEveryMinutes + adsPerBreak  ->  "breaks": { "everyMinutes", "ads" }
  //   logo { image, size: small|medium|large, flashEveryMinutes }  ->  logo { image, size, every, showFor }
  //   shuffleShows: true  ->  shows in a random order
  //   no "schedule"  ->  starts playing by itself ("autoplay"), like Pook TV did
  function adaptChannel(raw, rand = Math.random) {
    if (!raw || typeof raw !== "object") return raw;
    const c = Object.assign({}, raw);
    const pookStyle = "breakEveryMinutes" in c || "adsPerBreak" in c || "shuffleShows" in c ||
      (c.logo && typeof c.logo === "object" && ("flashEveryMinutes" in c.logo || typeof c.logo.size === "string"));
    if (!pookStyle) return c;
    if (!c.breaks) {
      const ads = c.adsPerBreak != null ? Number(c.adsPerBreak) : 2;
      c.breaks = { ads, everyMinutes: Number(c.breakEveryMinutes) || 0, minSeconds: c.breakMinSeconds };
    }
    if (c.logo && typeof c.logo === "object" && !("every" in c.logo)) {
      if (!c.logo.image) delete c.logo; // Pook TV's built-in logo: use the default logo instead
      else {
        const sizes = { small: 80, medium: 110, large: 160 };
        const logo = { image: c.logo.image, size: sizes[c.logo.size] || Number(c.logo.size) || 110 };
        const flash = Number(c.logo.flashEveryMinutes);
        if (flash > 0) { logo.every = flash * 60; logo.showFor = Math.min(15, flash * 30); }
        c.logo = logo;
      }
    }
    if (c.shuffleShows && Array.isArray(c.shows)) c.shows = shuffle(c.shows, rand);
    if (c.autoplay === undefined) c.autoplay = true;
    return c;
  }

  // "bumpers": the first and last video of every commercial break.
  // { "on": true, "shuffle": true, "first": [...], "last": [...] }. Each list can hold
  // { "title": ..., "src": ... } entries, single TikToks or YouTube videos, title cards or plain file paths.
  // "both": [...] is one list used for the first and the last. Returns null when off or empty.
  function parseBumpers(b) {
    if (!b || typeof b !== "object" || b.on === false) return null;
    const list = v => (Array.isArray(v) ? v : v ? [v] : [])
      .map(e => (typeof e === "string" ? { src: e } : e))
      .filter(e => e && (isYouTube(e) ? !!adYouTubeId(e) : isTikTok(e) ? !!adTikTokId(e) : e.src || isCard(e)));
    const both = list(b.both);
    const first = [...list(b.first), ...both], last = [...list(b.last), ...both];
    if (!first.length && !last.length) return null;
    // "maxSeconds": cut clips longer than this (0 = play them whole)
    return { first, last, shuffle: b.shuffle !== false, maxSeconds: Math.max(0, Number(b.maxSeconds) || 0) };
  }

  // Picks from a list: at random (never the same one twice in a row) or in order, round and round.
  function makePicker(pool, shuffleOn, rand = Math.random) {
    let next = 0, last = null;
    // `not`: one to avoid if there's another (the clip that already started this break)
    return function pick(not = null) {
      if (!pool.length) return null;
      let p;
      if (shuffleOn) {
        let ok = pool.filter(e => e !== last && e !== not);
        if (!ok.length) ok = pool.filter(e => e !== not);
        if (!ok.length) ok = pool;
        p = ok[Math.floor(rand() * ok.length)];
      } else {
        p = pool[next++ % pool.length];
        if (p === not) p = pool[next++ % pool.length];
      }
      last = p;
      return p;
    };
  }

  // "breaks": { "ads": 2, "everyMinutes": 15, "bumpers": {...} }. Returns null when breaks are off.
  function parseBreaks(b) {
    if (!b || typeof b !== "object") return null;
    const ads = Math.max(0, Math.floor(Number(b.ads) || 0));
    if (!ads) return null;
    const everyMinutes = Math.max(0, Number(b.everyMinutes) || 0);
    // a break lasts at least this long: more commercials play until it does (0 = just `ads` of them)
    const min = b.minSeconds == null ? 120 : Number(b.minSeconds);
    const minSeconds = min > 0 ? Math.min(600, min) : 0;
    return { ads, everyMinutes, minSeconds, bumpers: parseBumpers(b.bumpers) };
  }

  // One commercial as a timeline segment. YouTube and TikTok lengths aren't known in advance.
  function adSegment(entry, duration) {
    if (isYouTube(entry)) return { kind: "ad", entry, youtube: parseYouTube(entry.youtube), from: 0, to: 0, length: 0 };
    if (isTikTok(entry)) return { kind: "ad", entry, tiktok: adTikTokId(entry), from: 0, to: 0, length: 0 };
    const to = isStill(entry) ? stillSeconds(entry) : duration;
    return { kind: "ad", entry, src: entry.src, from: 0, to, length: to, still: isStill(entry) };
  }

  // Turn a list of videos into a timeline of segments, adding commercial breaks
  // between videos and (optionally) every N minutes inside long ones.
  // getDuration(src) must return a Promise of seconds, or null if the file can't load.
  // YouTube entries become a single "youtube" segment (their length isn't known in advance);
  // commercial breaks between YouTube videos are handled by the player.
  async function buildTimeline({ items, ads = [], breaks = null, rand = Math.random, getDuration, fillBreaks = false }) {
    // commercials: video files, pictures, title cards or single YouTube videos and TikToks (not playlists)
    ads = ads.filter(e => (isYouTube(e) ? !!adYouTubeId(e) : !isTikTok(e) || !!adTikTokId(e)));
    const bump = breaks && breaks.bumpers;
    const bumperEntries = bump ? [...bump.first, ...bump.last] : [];
    const srcs = [...new Set([...items, ...ads, ...bumperEntries]
      .filter(e => !isOnline(e) && !isStill(e)).map(e => e.src))];
    const durations = new Map(await Promise.all(srcs.map(async src => {
      let d = null;
      try { d = await getDuration(src); } catch { d = null; }
      return [src, d];
    })));
    const durOf = e => (isStill(e) ? stillSeconds(e) : durations.get(e.src));
    const playable = e => {
      if (isYouTube(e)) return !!parseYouTube(e.youtube);
      if (isTikTok(e)) { const t = parseTikTok(e.tiktok); return !!(t && t.id); }
      const d = durOf(e);
      return Number.isFinite(d) && d > 0;
    };
    const programs = items.filter(playable);
    const adPool = breaks ? ads.filter(playable) : [];
    const adSet = new Set(ads);
    const segments = [];
    let lastAd = null;
    // live TV needs every length in advance, so it leaves out TikTok and YouTube ones
    const bumperOk = e => playable(e) && !(fillBreaks && isOnline(e));
    const pickFirst = bump ? makePicker(bump.first.filter(bumperOk), bump.shuffle, rand) : () => null;
    const pickLast = bump ? makePicker(bump.last.filter(bumperOk), bump.shuffle, rand) : () => null;
    const addBumper = (entry, role) => {
      if (entry) segments.push(Object.assign(adSegment(entry, durOf(entry)), { role }));
      return entry;
    };

    function addBreak() {
      if (!adPool.length) return;
      const opener = addBumper(pickFirst(), "first");
      const played = new Set();
      let seconds = 0;
      for (let i = 0; i < breaks.ads; i++) {
        let pick = adPool[Math.floor(rand() * adPool.length)];
        for (let tries = 0; pick === lastAd && adPool.length > 1 && tries < 6; tries++) {
          pick = adPool[Math.floor(rand() * adPool.length)];
        }
        lastAd = pick;
        segments.push(adSegment(pick, durOf(pick)));
        played.add(pick);
        seconds += isOnline(pick) ? 0 : durOf(pick);
      }
      // Live TV needs the whole break in advance; otherwise the player adds commercials as it goes.
      while (fillBreaks && seconds < breaks.minSeconds) {
        const left = adPool.filter(e => !played.has(e) && !isOnline(e));
        if (!left.length) break;
        const pick = lastAd = left[Math.floor(rand() * left.length)];
        segments.push(adSegment(pick, durOf(pick)));
        played.add(pick);
        seconds += durOf(pick);
      }
      addBumper(pickLast(opener), "last");
    }

    programs.forEach((entry, idx) => {
      const next = programs[idx + 1];
      if (isYouTube(entry)) {
        segments.push({ kind: "youtube", entry, youtube: parseYouTube(entry.youtube), from: 0, to: 0, part: 1, parts: 1 });
        if (next && !adSet.has(next)) addBreak();
        return;
      }
      if (isTikTok(entry)) {
        segments.push({ kind: "tiktok", entry, tiktok: parseTikTok(entry.tiktok).id, from: 0, to: 0, part: 1, parts: 1 });
        if (next && !adSet.has(next)) addBreak();
        return;
      }
      const dur = durOf(entry);
      const isAd = adSet.has(entry);
      const still = isStill(entry);
      const cuts = [0];
      if (!isAd && !still && adPool.length && breaks.everyMinutes > 0) {
        const step = breaks.everyMinutes * 60;
        // no break in the last 2 minutes of a video
        for (let t = step; t < dur - 120; t += step) cuts.push(t);
      }
      cuts.push(dur);
      const parts = cuts.length - 1;
      for (let c = 0; c < parts; c++) {
        if (c > 0) addBreak();
        segments.push({ kind: isAd ? "ad" : "program", entry, src: entry.src, still,
          from: cuts[c], to: cuts[c + 1], part: c + 1, parts });
      }
      if (next && !isAd && !adSet.has(next)) addBreak();
    });

    for (const s of segments) s.length = s.to - s.from;
    return {
      segments,
      total: segments.reduce((sum, s) => sum + s.length, 0),
      missing: items.filter(e => !playable(e)),
    };
  }

  // Find which segment is playing `offset` seconds into a timeline.
  function locate(segments, offset) {
    if (offset < 0) return null;
    let t = 0;
    for (let i = 0; i < segments.length; i++) {
      if (offset < t + segments[i].length) return { index: i, delta: offset - t };
      t += segments[i].length;
    }
    return null;
  }

  const api = { parseTime, parseDays, findCurrentSlot, todaysSlots, resolveSlotItems,
    parseBreaks, adSegment, parseBumpers, makePicker, buildTimeline, locate, seededRandom, shuffle,
    parseYouTube, isYouTube, parseTikTok, isTikTok, isOnline,
    isCard, isImage, isStill, stillSeconds, adaptChannel, adYouTubeId, adTikTokId };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PookSchedule = api;
})(typeof window !== "undefined" ? window : globalThis);
