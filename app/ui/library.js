// One index per library snapshot. A click or a keystroke can reuse the order,
// rotation membership and filter counts even when the library has thousands of items.
const LIBRARY_FILTERS = {
  all: "All", live: "Live", rotation: "Rotation", video: "Videos",
  scene: "Scenes", image: "Images", web: "HTML",
};
const LIBRARY_SORTS = {
  newest: "Newest", oldest: "Oldest", name: "Name", size: "Largest files", pixels: "Highest resolution",
};
const LIBRARY_COSTS = { all: "Any cost", light: "Light", medium: "Medium", heavy: "Heavy", unknown: "Unrated" };

class LibraryIndex {
  constructor(state) {
    this.state = state;
    this.byId = new Map();
    this.displayPools = new Map();
    this.counts = Object.fromEntries(Object.keys(LIBRARY_FILTERS).map((key) => [key, 0]));
    this.counts.all = state.items.length;
    for (const item of state.items) {
      this.byId.set(item.id, item);
      this.counts[item.kind]++;
    }
    this.setRotation(state.config.rotation);
    this.setDisplays(state.displays);
    this.newest = [...state.items].sort((a, b) => b.added - a.added || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  setRotation({ pool }) {
    this.displayPools.clear();
    if (this.pool?.length === pool.length && pool.every((id, i) => id === this.pool[i])) return;
    this.pool = pool;
    this.rotation = new Set(pool);
    this.counts.rotation = 0;
    for (const id of this.rotation) if (this.byId.has(id)) this.counts.rotation++;
    if (this.last?.filter === "rotation") this.last = null;
  }

  setDisplays(displays) {
    // Pausing or resuming leaves the library order, display buttons and live filter intact.
    const same = this.displays?.length === displays.length && displays.every((d, i) => {
      const prev = this.displays[i];
      return d.key === prev.key && d.name === prev.name && d.primary === prev.primary && d.item === prev.item;
    });
    this.displays = displays;
    if (same) this.live.clear();
    else this.live = new Map();
    for (const d of displays) {
      if (!d.item || !this.byId.has(d.item)) continue;
      if (!this.live.has(d.item)) this.live.set(d.item, []);
      this.live.get(d.item).push(d);
    }
    this.counts.live = this.live.size;
    if (!same && this.last?.filter === "live") this.last = null;
    return !same;
  }

  displayPool(key) {
    if (!this.displayPools.has(key)) {
      this.displayPools.set(key, new Set(this.state.config.rotation.displayPools?.[key]));
    }
    return this.displayPools.get(key);
  }

  ordered(sort) {
    if (sort === "newest") return this.newest;
    if (this.sort !== sort) {
      this.sort = sort;
      const compare = {
        oldest: (a, b) => a.added - b.added,
        name: (a, b) => this.names.compare(a.name, b.name),
        size: (a, b) => b.size - a.size,
        pixels: (a, b) => (b.width * b.height || 0) - (a.width * a.height || 0),
      }[sort];
      if (sort === "name") this.names ??= new Intl.Collator(LANG, { numeric: true, sensitivity: "base" });
      this.sorted = [...this.newest].sort(compare);
    }
    return this.sorted;
  }

  // A generated thumbnail changes one item. Keep the other search strings and
  // indexes, including when a full state event arrived during image decoding.
  previewSaved(id, width, height) {
    const item = this.byId.get(id);
    if (!item) return false;
    item.thumb = item.poster = true;
    if (item.width == null && width) {
      item.width = width;
      item.height = height;
      this.text?.delete(id);
      if (this.sort === "pixels") this.sort = null;
      this.last = null;
    }
    return true;
  }

  // Build the search text only if someone searches. Include both displayed labels and
  // raw codec/kind names so "4k h.264" and "4k h264" find the same videos.
  searchText(e) {
    this.text ??= new Map();
    if (!this.text.has(e.id)) {
      const dimensions = e.width && e.height ? `${e.width}x${e.height}` : "";
      this.text.set(e.id, [e.name, e.kind, kindLabel(e), e.codec, e.codec && codecName(e.codec),
        resLabel(e), dimensions, e.workshop, ...(e.tags ?? [])].join(" ").toLowerCase());
    }
    return this.text.get(e.id);
  }

  results({ filter, cost, sort, query }) {
    const q = query.trim().toLowerCase();
    const last = this.last;
    if (last && last.filter === filter && last.cost === cost && last.sort === sort && last.q === q) return last.items;
    const words = q ? q.split(/\s+/) : [];
    let items = this.ordered(sort);
    if (filter !== "all" || cost !== "all" || q) {
      items = items.filter((e) => {
        if (filter === "live" && !this.live.has(e.id)) return false;
        if (filter === "rotation" && !this.rotation.has(e.id)) return false;
        if (filter !== "all" && filter !== "live" && filter !== "rotation" && e.kind !== filter) return false;
        if (cost !== "all" && (e.cost?.level ?? "unknown") !== cost) return false;
        if (!words.length) return true;
        const text = this.searchText(e);
        return words.every((word) => text.includes(word));
      });
    }
    this.last = { filter, cost, sort, q, items };
    return items;
  }
}

// Keep two extra rows at both ends. Padding stands in for all rows outside this window.
function tileWindow(count, columns, stride, scrollTop, height) {
  const rows = Math.ceil(count / columns);
  const top = Math.min(Math.max(0, scrollTop), Math.max(0, rows * stride - height));
  const first = Math.max(0, Math.floor(top / stride) - 2);
  const end = Math.min(rows, Math.ceil((top + height) / stride) + 2);
  return { start: first * columns, end: Math.min(count, end * columns), before: first * stride, after: (rows - end) * stride };
}

// The grid owns its children, separately from the page morph. Measure a real tile on
// resize so font metrics, scaling and column widths stay in sync with the stylesheet.
class LibraryGrid {
  constructor(grid) {
    this.grid = grid;
    this.wrap = grid.parentElement;
    this.observer = new ResizeObserver(() => this.measure());
    this.observer.observe(this.wrap);
  }

  update(items, hero, reset) {
    const { live, rotation } = library();
    const sameTiles = this.items === items && this.picking === S.picking && this.live === live && this.rotation === rotation;
    this.live = live;
    this.rotation = rotation;
    this.items = items;
    this.hero = hero;
    this.picking = S.picking;
    if (reset) this.wrap.scrollTop = 0;
    if (!this.stride) this.measure();
    else if (!sameTiles || reset) this.draw(true);
    else {
      // Selection and preview changes leave all the media and labels untouched.
      for (const tile of this.grid.children) {
        const id = tile.dataset.id;
        if (this.picking) {
          const picked = S.picked.has(id);
          tile.classList.toggle("picked", picked);
          if (tile.getAttribute("aria-pressed") !== String(picked)) tile.setAttribute("aria-pressed", String(picked));
        } else tile.classList.toggle("sel", id === hero);
      }
    }
  }

  select(tile) {
    this.hero = tile.dataset.id;
    this.grid.querySelector(".sel")?.classList.remove("sel");
    tile.classList.add("sel");
  }

  measure() {
    const { grid, wrap } = this;
    if (!grid.isConnected || !wrap.clientWidth) return;
    const row = this.stride ? wrap.scrollTop / this.stride : 0;
    const anchor = Math.floor(row) * (this.columns || 0);
    if (!grid.firstElementChild) grid.innerHTML = tileHtml(this.items[0], false);
    grid.style.gridAutoRows = "";
    const css = getComputedStyle(grid);
    this.columns = css.gridTemplateColumns.split(" ").length;
    const height = Math.ceil(grid.firstElementChild.getBoundingClientRect().height);
    if (!height) return;
    grid.style.gridAutoRows = height + "px";
    this.stride = height + parseFloat(css.rowGap);
    this.height = wrap.clientHeight;
    // On a narrower window the new rows may extend well past the old scroll limit.
    // Give the grid its new height before asking the browser to restore the anchor.
    const top = (Math.floor(anchor / this.columns) + row % 1) * this.stride;
    this.draw(true, top);
    wrap.scrollTop = top;
  }

  draw(force = false, top = this.wrap.scrollTop) {
    if (!this.stride) return;
    const { grid, items } = this;
    const range = tileWindow(items.length, this.columns, this.stride, top, this.height);
    const { start, end, before, after } = range;
    if (!force && start === this.start && end === this.end) return;
    const focusId = force && grid.contains(document.activeElement) && document.activeElement.closest(".tile")?.dataset.id;
    const html = (a, b) => items.slice(a, b).map((e) => tileHtml(e, e.id === this.hero)).join("");
    grid.style.paddingBlock = `${before}px ${after}px`;
    if (force || start >= this.end || end <= this.start) {
      morph(grid, html(start, end));
    } else {
      // Scrolling past one row keeps the others, including focus and decoded images.
      for (let i = this.start; i < start; i++) grid.firstElementChild.remove();
      for (let i = this.end; i > end; i--) grid.lastElementChild.remove();
      if (start < this.start) grid.insertAdjacentHTML("afterbegin", html(start, this.start));
      if (end > this.end) grid.insertAdjacentHTML("beforeend", html(this.end, end));
    }
    this.start = start;
    this.end = end;
    // An import can shift the focused tile to a different row or out of the
    // mounted window. Keyboard actions must keep targeting that wallpaper.
    if (focusId && document.activeElement.dataset.id !== focusId) {
      this.reveal(items.findIndex((e) => e.id === focusId), true);
    }
  }

  // Focus a result even when its row has not been created yet.
  reveal(index, focus = false) {
    if (!this.stride || index < 0 || index >= this.items.length) return;
    const top = Math.floor(index / this.columns) * this.stride;
    if (top < this.wrap.scrollTop) this.wrap.scrollTop = top;
    else if (top + this.stride > this.wrap.scrollTop + this.height)
      this.wrap.scrollTop = top + this.stride - this.height;
    this.draw();
    if (focus) this.grid.children[index - this.start]?.focus({ preventScroll: true });
  }
}
