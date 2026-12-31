/* Origin theme runtime — vanilla custom elements, no build step.
   Server HTML is the truth: connectedCallback wires listeners and refines
   (never reveals) UI, so bfcache restores keep working. */
(() => {
  "use strict";

  const CART_CHANGED = "riqra:cart-changed";
  const PRODUCT_ADDED = "riqra:product-added";
  const OUT_OF_STOCK_MESSAGE = "Este producto está agotado.";
  // Per-visit lock for the cart→checkout suggested-products modal: set when the
  // modal opens, cleared once the shopper proceeds to checkout (so the next cart
  // visit shows it again — mirrors the legacy behavior).
  const SUGGESTED_SEEN = "riqra:suggested-seen";

  function notifyCartChanged() {
    window.dispatchEvent(new Event(CART_CHANGED));
  }

  function notifyProductAdded(title, quantity) {
    window.dispatchEvent(
      new CustomEvent(PRODUCT_ADDED, {
        detail: { title: title || "", quantity: Math.max(1, Number(quantity) || 1) },
      }),
    );
  }

  // Must outlast the panel's `duration-300` transition in header.liquid, or the
  // notice snaps to hidden mid-fade.
  const NOTICE_HIDE_MS = 300;
  const NOTICE_VISIBLE_MS = 5000;

  async function cartWrite(url, body) {
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      return { ok: false, data: null };
    }
    let data = null;
    try {
      data = await res.json();
    } catch {}
    return { ok: res.ok, data };
  }

  const addToCart = (variantId, quantity) => cartWrite("/cart/add.js", { id: variantId, quantity });
  const changeCart = (variantId, quantity) => cartWrite("/cart/change.js", { id: variantId, quantity });

  function cartErrorMessage(data) {
    return (
      (data && (data.description || data.message || (data.errors && data.errors[0] && data.errors[0].message))) ||
      "No se pudo actualizar el carrito."
    );
  }

  // Per-variant order quantity rule (min / max / increment). Mirrors
  // packages/shared/src/utils/quantity-rule.ts — a theme cannot import it, and
  // the server snaps every write the same way, so the stepper never shows a
  // number the cart would not store.
  const DEFAULT_QUANTITY_RULE = { min: 1, max: null, increment: 1 };

  // Reads a rule off a variant's `quantity_rule` JSON or an element's
  // data-qty-* attributes; anything missing or malformed falls back to the
  // default, so a stepper never steps by NaN.
  function toQuantityRule(raw) {
    if (!raw) return DEFAULT_QUANTITY_RULE;
    const positive = (value, fallback) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };
    const max = Number(raw.max);
    return {
      min: positive(raw.min, 1),
      max: Number.isFinite(max) && max > 0 ? max : null,
      increment: positive(raw.increment, 1),
    };
  }

  function datasetQuantityRule(element) {
    if (!element) return DEFAULT_QUANTITY_RULE;
    const data = element.dataset;
    return toQuantityRule({ min: data.qtyMin, max: data.qtyMax, increment: data.qtyIncrement });
  }

  function quantityRuleFloor(rule) {
    return Math.ceil(Math.max(1, rule.min) / rule.increment) * rule.increment;
  }

  // Highest orderable quantity: the rule's max and, when known, the available
  // stock — whichever is lower, pulled down onto the grid. Null when unbounded.
  function quantityRuleCeiling(rule, available = null) {
    const bounds = [rule.max, available].filter((value) => value !== null);
    if (bounds.length === 0) return null;
    return Math.floor(Math.min(...bounds) / rule.increment) * rule.increment;
  }

  // "1 punto", "1,250 puntos": mirrors formatPoints in @riqra/shared.
  const formatPoints = (points, locale) =>
    `${new Intl.NumberFormat(locale).format(points)} ${points === 1 ? "punto" : "puntos"}`;

  // Legacy counters explained why a stepper stops: "Mínimo N" while the
  // line sits at the floor ("+" jumped straight there, "−" removes it),
  // "Máximo N" once it reaches the ceiling.
  function quantityLimitHint(rule, quantity) {
    if (quantity <= 0) return "";
    const ceiling = quantityRuleCeiling(rule);
    if (ceiling !== null && quantity >= ceiling) return `Máximo ${ceiling}`;
    const floor = quantityRuleFloor(rule);
    return floor > 1 && quantity <= floor ? `Mínimo ${floor}` : "";
  }

  // Snaps a quantity (≥ 1) onto the grid — "up" for an add or a stepper
  // increase, "nearest" for a typed set — then into [floor, ceiling]. Mirrors
  // snapQuantity in @riqra/shared. It never returns less than the floor: an
  // over-stock request is a rejection to surface, not a silent decrease.
  function snapQuantity(rule, quantity, mode, available = null) {
    const steps = quantity / rule.increment;
    const onGrid = (mode === "up" ? Math.ceil(steps) : Math.round(steps)) * rule.increment;
    const floor = quantityRuleFloor(rule);
    const ceiling = quantityRuleCeiling(rule, available);
    if (onGrid < floor) return floor;
    if (ceiling !== null && onGrid > ceiling) return Math.max(floor, ceiling);
    return onGrid;
  }

  // One GET shared by every widget on the page, invalidated on any cart write
  // and on bfcache restores (the snapshot may be stale there).
  let cartSnapshot = null;
  let cartGeneration = 0;
  function readCart() {
    cartSnapshot ??= fetch("/cart.js")
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null);
    return cartSnapshot;
  }
  // Bumped on invalidation so a reader that awaited a superseded snapshot
  // drops its continuation: the GET is not cancellable and an older one can
  // land last, repainting a cart that is already gone.
  function invalidateCart() {
    cartSnapshot = null;
    cartGeneration++;
  }
  window.addEventListener(CART_CHANGED, invalidateCart);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) invalidateCart();
  });

  function quantityIn(cart, variantId) {
    const items = cart && Array.isArray(cart.items) ? cart.items : [];
    const line = items.find((item) => String(item.variant_id ?? item.id) === String(variantId));
    return line ? line.quantity : null;
  }

  // The ladder is contiguous from qty 1 (price-lists spec), so the active tier
  // is the last one whose min_qty the quantity reaches.
  function activeTierFor(tiers, quantity) {
    let active = null;
    for (const tier of tiers) if (Number(tier.min_qty) <= quantity) active = tier;
    return active;
  }

  // A source holds one template per variant (PDP) or a single unkeyed one (card).
  function tierRowsTemplate(source) {
    const templates = [...source.querySelectorAll("template[data-tier-rows]")];
    const variantId = source.dataset.variantId;
    if (!variantId) return templates[0] ?? null;
    return templates.find((template) => template.dataset.variantId === variantId) ?? null;
  }

  function highlightTierRows(rowsEl, activeMinQty) {
    for (const row of rowsEl.querySelectorAll("[data-min-qty]")) {
      const isActive = Number(row.dataset.minQty) === activeMinQty;
      row.classList.toggle("bg-[#F5F5F5]", isActive);
      if (isActive) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
    }
  }

  async function fetchSectionFragment(sectionId, path) {
    const res = await fetch(
      `/api/sections?path=${encodeURIComponent(path)}&sections=${encodeURIComponent(sectionId)}`,
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const sections = await res.json();
    const html = sections ? sections[sectionId] : null;
    if (typeof html !== "string") throw new Error("missing fragment");
    return html;
  }

  // Body scroll-freeze shared by overlays (cart/nav drawer, suggested-products
  // modal, promo popup). position:fixed because iOS Safari ignores
  // overflow:hidden. Owners are tracked so overlapping overlays (the delayed
  // popup under an open drawer) release the freeze only when the last one
  // closes.
  const scrollLockOwners = new Set();
  let scrollLockY = 0;
  function lockScroll(owner) {
    if (scrollLockOwners.size === 0) {
      scrollLockY = window.scrollY;
      document.body.style.position = "fixed";
      document.body.style.top = `-${scrollLockY}px`;
      document.body.style.width = "100%";
    }
    scrollLockOwners.add(owner);
  }
  function unlockScroll(owner) {
    if (!scrollLockOwners.delete(owner) || scrollLockOwners.size > 0) return;
    document.body.style.position = "";
    document.body.style.top = "";
    document.body.style.width = "";
    // Instant: the storefront's html scrolls smoothly, which would carry the
    // page up from the top instead of putting it back where it was.
    window.scrollTo({ top: scrollLockY, behavior: "instant" });
  }

  // Overlays share one document keydown listener so Escape closes only the
  // most recently opened overlay (a drawer over the delayed popup), instead of
  // every open overlay at once. Re-pushing moves an overlay back to the top.
  const escapeHandlers = [];
  function onEscapeKeydown(event) {
    if (event.key !== "Escape") return;
    const handler = escapeHandlers[escapeHandlers.length - 1];
    if (handler) handler();
  }
  function pushEscapeHandler(handler) {
    removeEscapeHandler(handler);
    if (escapeHandlers.length === 0) document.addEventListener("keydown", onEscapeKeydown);
    escapeHandlers.push(handler);
  }
  function removeEscapeHandler(handler) {
    const index = escapeHandlers.indexOf(handler);
    if (index === -1) return;
    escapeHandlers.splice(index, 1);
    if (escapeHandlers.length === 0) document.removeEventListener("keydown", onEscapeKeydown);
  }

  // Overlays the header section paints (nav drawer, cart toast) show through
  // the top layer: the storefront wraps the header group in a sticky band that
  // carries a z-index, and no z-index on a descendant escapes the stacking
  // context that opens. showPopover/hidePopover throw when the state already
  // matches, so both calls are guarded.
  function openOverlay(el) {
    if (el && !el.matches(":popover-open")) el.showPopover();
  }
  function closeOverlay(el) {
    if (el && el.matches(":popover-open")) el.hidePopover();
  }

  // Editor canvas only: the preview fires these on a section wrapper as the
  // merchant selects and leaves it. Overlays that would otherwise cover the
  // whole canvas show only while their own section is selected.
  const SECTION_SELECT = "riqra:section:select";
  const SECTION_DESELECT = "riqra:section:deselect";
  function onEditorSelection(el, onChange) {
    const handler = (event) => {
      if (event.target.contains(el)) onChange(event.type === SECTION_SELECT);
    };
    document.addEventListener(SECTION_SELECT, handler);
    document.addEventListener(SECTION_DESELECT, handler);
    return () => {
      document.removeEventListener(SECTION_SELECT, handler);
      document.removeEventListener(SECTION_DESELECT, handler);
    };
  }

  class OriginDrawer extends HTMLElement {
    connectedCallback() {
      this._onEscape = () => this.setOpen(false);
      this._onClick = (event) => {
        if (event.target.closest("[data-drawer-open]")) this.setOpen(true);
        else if (event.target.closest("[data-drawer-close]")) this.setOpen(false);
        else if (event.target.closest("[data-search-toggle]")) this.toggleSearch();
      };
      this.addEventListener("click", this._onClick);
    }

    disconnectedCallback() {
      this.removeEventListener("click", this._onClick);
      removeEscapeHandler(this._onEscape);
      unlockScroll(this);
    }

    setOpen(open) {
      const drawer = this.querySelector("[data-drawer]");
      if (!drawer || drawer.matches(":popover-open") === open) return;
      if (open) openOverlay(drawer);
      else closeOverlay(drawer);
      this.querySelector("[data-drawer-open]")?.setAttribute("aria-expanded", String(open));
      if (open) {
        lockScroll(this);
        pushEscapeHandler(this._onEscape);
      } else {
        unlockScroll(this);
        removeEscapeHandler(this._onEscape);
      }
    }

    toggleSearch() {
      const panel = this.querySelector("[data-search-panel]");
      if (!panel) return;
      panel.hidden = !panel.hidden;
      this.querySelector("[data-search-toggle]")?.setAttribute("aria-expanded", String(!panel.hidden));
      if (!panel.hidden) panel.querySelector("input")?.focus();
    }
  }

  class OriginCartNotice extends HTMLElement {
    connectedCallback() {
      this.panel = this.querySelector("[data-cart-notice]");
      this.message = this.querySelector("[data-cart-notice-message]");
      this._onProductAdded = (event) => this.show(event.detail);
      this._onClose = () => this.hide();
      window.addEventListener(PRODUCT_ADDED, this._onProductAdded);
      this.querySelector("[data-cart-notice-close]")?.addEventListener("click", this._onClose);
    }

    disconnectedCallback() {
      window.removeEventListener(PRODUCT_ADDED, this._onProductAdded);
      this.querySelector("[data-cart-notice-close]")?.removeEventListener("click", this._onClose);
      cancelAnimationFrame(this._showFrame);
      clearTimeout(this._visibleTimer);
      clearTimeout(this._hideTimer);
    }

    show({ title, quantity }) {
      if (!this.panel || !this.message) return;
      const name = title.trim();
      if (name) {
        this.message.textContent = quantity === 1 ? name : `${quantity} unidades de ${name}`;
      } else {
        this.message.textContent =
          quantity === 1 ? "Producto agregado" : `${quantity} productos agregados`;
      }

      clearTimeout(this._visibleTimer);
      clearTimeout(this._hideTimer);
      cancelAnimationFrame(this._showFrame);
      openOverlay(this.panel);
      this._showFrame = requestAnimationFrame(() => {
        this._showFrame = requestAnimationFrame(() => {
          this.panel?.setAttribute("data-visible", "");
        });
      });
      this._visibleTimer = setTimeout(() => this.hide(), NOTICE_VISIBLE_MS);
    }

    hide() {
      if (!this.panel || !this.panel.matches(":popover-open")) return;
      clearTimeout(this._visibleTimer);
      this.panel.removeAttribute("data-visible");
      clearTimeout(this._hideTimer);
      this._hideTimer = setTimeout(() => {
        closeOverlay(this.panel);
      }, NOTICE_HIDE_MS);
    }
  }

  class OriginNav extends HTMLElement {
    connectedCallback() {
      this._closeTimer = null;
      this._onEscape = () => this.setOpen(false);
      const root = this.querySelector("[data-nav-root]");
      if (root) {
        root.addEventListener("mouseenter", () => {
          clearTimeout(this._closeTimer);
          this.setOpen(true);
        });
        root.addEventListener("mouseleave", () => {
          clearTimeout(this._closeTimer);
          this._closeTimer = setTimeout(() => this.setOpen(false), 150);
        });
      }
      this.querySelector("[data-nav-toggle]")?.addEventListener("click", () => {
        const panel = this.querySelector("[data-nav-panel]");
        this.setOpen(panel ? panel.hidden : false);
      });
      for (const item of this.querySelectorAll("[data-nav-item]")) {
        const activate = () => this.activate(item.dataset.index);
        item.addEventListener("mouseenter", activate);
        item.addEventListener("focus", activate);
      }
      const strip = this.querySelector("[data-strip]");
      if (strip) {
        strip.addEventListener("scroll", () => this.updatePaddles());
        this._onResize = () => this.updatePaddles();
        window.addEventListener("resize", this._onResize);
        this.querySelector("[data-strip-prev]")?.addEventListener("click", () => this.scrollStrip(-1));
        this.querySelector("[data-strip-next]")?.addEventListener("click", () => this.scrollStrip(1));
        this.updatePaddles();
      }
    }

    disconnectedCallback() {
      clearTimeout(this._closeTimer);
      if (this._onResize) window.removeEventListener("resize", this._onResize);
      removeEscapeHandler(this._onEscape);
    }

    setOpen(open) {
      const panel = this.querySelector("[data-nav-panel]");
      const toggle = this.querySelector("[data-nav-toggle]");
      if (!panel || panel.hidden === !open) return;
      panel.hidden = !open;
      toggle?.setAttribute("aria-expanded", String(open));
      toggle?.querySelector("svg")?.classList.toggle("rotate-180", open);
      if (open) pushEscapeHandler(this._onEscape);
      else removeEscapeHandler(this._onEscape);
    }

    activate(index) {
      for (const item of this.querySelectorAll("[data-nav-item]")) {
        item.toggleAttribute("data-active", item.dataset.index === index);
      }
      for (const pane of this.querySelectorAll("[data-nav-pane]")) {
        pane.hidden = pane.dataset.index !== index;
      }
    }

    updatePaddles() {
      const strip = this.querySelector("[data-strip]");
      if (!strip) return;
      const prev = this.querySelector("[data-strip-prev]");
      const next = this.querySelector("[data-strip-next]");
      if (prev) prev.hidden = !(strip.scrollLeft > 4);
      if (next) next.hidden = !(strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 4);
    }

    scrollStrip(dir) {
      const strip = this.querySelector("[data-strip]");
      strip?.scrollBy({ left: dir * strip.clientWidth * 0.8, behavior: "smooth" });
    }
  }

  class OriginScroller extends HTMLElement {
    connectedCallback() {
      const track = this.querySelector("[data-scroll-track]");
      if (!track) return;
      track.addEventListener("scroll", () => this.updatePaddles());
      this._onResize = () => this.updatePaddles();
      window.addEventListener("resize", this._onResize);
      this.querySelector("[data-scroll-prev]")?.addEventListener("click", () => this.scrollTrack(-1));
      this.querySelector("[data-scroll-next]")?.addEventListener("click", () => this.scrollTrack(1));
      this.updatePaddles();
    }

    disconnectedCallback() {
      if (this._onResize) window.removeEventListener("resize", this._onResize);
    }

    updatePaddles() {
      const track = this.querySelector("[data-scroll-track]");
      if (!track) return;
      const prev = this.querySelector("[data-scroll-prev]");
      const next = this.querySelector("[data-scroll-next]");
      if (prev) prev.hidden = !(track.scrollLeft > 4);
      if (next) next.hidden = !(track.scrollLeft + track.clientWidth < track.scrollWidth - 4);
    }

    scrollTrack(dir) {
      const track = this.querySelector("[data-scroll-track]");
      track?.scrollBy({ left: dir * track.clientWidth * 0.9, behavior: "smooth" });
    }
  }

  class OriginSlideshow extends HTMLElement {
    connectedCallback() {
      this.index = 0;
      this.count = this.querySelectorAll("[data-slide]").length;
      this.querySelector("[data-prev]")?.addEventListener("click", () => this.go(this.index - 1));
      this.querySelector("[data-next]")?.addEventListener("click", () => this.go(this.index + 1));
      for (const dot of this.querySelectorAll("[data-dot]")) {
        dot.addEventListener("click", () => this.go(Number(dot.dataset.index)));
      }
      if (this.dataset.autoplay === "true" && this.count > 1) {
        const interval = Number(this.dataset.interval) || 3000;
        this._timer = setInterval(() => this.go(this.index + 1), interval);
      }
    }

    disconnectedCallback() {
      clearInterval(this._timer);
    }

    go(next) {
      if (this.count === 0) return;
      this.index = ((next % this.count) + this.count) % this.count;
      const track = this.querySelector("[data-track]");
      if (track) track.style.transform = `translateX(-${this.index * 100}%)`;
      this.querySelectorAll("[data-slide]").forEach((slide, i) => {
        const off = i !== this.index;
        if (off) slide.setAttribute("aria-hidden", "true");
        else slide.removeAttribute("aria-hidden");
        slide.toggleAttribute("inert", off);
        const link = slide.querySelector("a");
        if (link) {
          if (off) link.setAttribute("tabindex", "-1");
          else link.removeAttribute("tabindex");
        }
      });
      this.querySelectorAll("[data-dot]").forEach((dot, i) => {
        dot.toggleAttribute("data-active", i === this.index);
        if (i === this.index) dot.setAttribute("aria-current", "true");
        else dot.removeAttribute("aria-current");
      });
    }
  }

  class OriginProductForm extends HTMLElement {
    connectedCallback() {
      let variants = [];
      try {
        variants = JSON.parse(this.querySelector("[data-variants]")?.textContent || "[]");
      } catch {}
      this.variants = Array.isArray(variants) ? variants : [];
      let productImages = [];
      try {
        productImages = JSON.parse(this.querySelector("[data-product-images]")?.textContent || "[]");
      } catch {}
      this.productImages = Array.isArray(productImages) ? productImages : [];
      let variantStock = {};
      try {
        variantStock = JSON.parse(this.querySelector("[data-variant-stock]")?.textContent || "{}");
      } catch {}
      this.variantStock = variantStock && typeof variantStock === "object" ? variantStock : {};
      // The server-rendered rail, so the first render doesn't rebuild it.
      this.galleryKey = [...this.querySelectorAll("[data-thumb]")].map((t) => t.dataset.image).join("\n");
      this.selects = [...this.querySelectorAll("[data-option-select]")];
      this.quantity = 0;
      this.busy = false;
      this.selected = this.resolve();
      this.allVariantsUnavailable = this.variants.every((variant) => !variant.available);
      this.errorMessage = null;

      // The stepper is the line quantity, so the cart drives it and the rung
      // follows it. Server renders the empty-cart state; the sync refines it.
      this.cart = null;
      this._onCartChanged = () => this.syncCart();
      this._onPageShow = (event) => {
        if (event.persisted) this.syncCart();
      };
      window.addEventListener(CART_CHANGED, this._onCartChanged);
      window.addEventListener("pageshow", this._onPageShow);
      this.renderVariant();
      this.syncCart();

      for (const select of this.selects) {
        select.addEventListener("change", () => {
          this.selected = this.resolve();
          this.errorMessage = null;
          this.adoptCartQuantity();
          this.renderVariant();
        });
      }
      this.querySelector("riqra-subscribe")?.addEventListener("change", () => this.renderVariant());
      this.querySelector("[data-qty-minus]")?.addEventListener("click", () => this.step(-1));
      this.querySelector("[data-qty-plus]")?.addEventListener("click", () => this.step(1));
      const quantityInput = this.querySelector("[data-qty-input]");
      if (quantityInput) {
        quantityInput.addEventListener("input", () => {
          quantityInput.value = quantityInput.value.replace(/\D/g, "");
        });
        quantityInput.addEventListener("blur", () => this.commitDraft());
        quantityInput.addEventListener("keydown", (event) => {
          if (event.key === "Enter") quantityInput.blur();
        });
      }

      // Delegated: the rail is rebuilt whenever the selected variant's gallery differs.
      this.querySelector("[data-thumbs]")?.addEventListener("click", (event) => {
        const thumb = event.target.closest("[data-thumb]");
        if (!thumb) return;
        for (const other of this.querySelectorAll("[data-thumb]")) {
          other.toggleAttribute("data-active", other === thumb);
        }
        const main = this.querySelector("[data-main-image]");
        if (main && thumb.dataset.image) main.src = thumb.dataset.image;
      });

      const zoom = this.querySelector("[data-zoom]");
      const main = this.querySelector("[data-main-image]");
      if (zoom && main) {
        zoom.addEventListener("mousemove", (event) => {
          const rect = zoom.getBoundingClientRect();
          main.style.transform = "scale(2.5)";
          main.style.transformOrigin = `${((event.clientX - rect.left) / rect.width) * 100}% ${((event.clientY - rect.top) / rect.height) * 100}%`;
        });
        zoom.addEventListener("mouseleave", () => {
          main.style.transform = "";
          main.style.transformOrigin = "";
        });
      }

      // Server renders the toggle whenever clamping is on; the measurement only
      // refines (hides it when the description doesn't overflow).
      const desc = this.querySelector("[data-desc]");
      const toggle = this.querySelector("[data-desc-toggle]");
      if (desc && toggle) {
        this.expanded = false;
        if (desc.scrollHeight <= desc.clientHeight + 1) toggle.hidden = true;
        toggle.addEventListener("click", () => {
          this.expanded = !this.expanded;
          toggle.hidden = false;
          desc.classList.toggle("overflow-hidden", !this.expanded);
          desc.classList.toggle("[display:-webkit-box]", !this.expanded);
          desc.classList.toggle("[-webkit-box-orient:vertical]", !this.expanded);
          desc.style.webkitLineClamp = this.expanded ? "" : desc.dataset.clamp;
          toggle.textContent = this.expanded ? "Ver menos" : "Ver más";
        });
      }
    }

    disconnectedCallback() {
      window.removeEventListener(CART_CHANGED, this._onCartChanged);
      window.removeEventListener("pageshow", this._onPageShow);
    }

    async syncCart() {
      const generation = cartGeneration;
      const cart = await readCart();
      if (generation !== cartGeneration || !this.isConnected) return;
      this.cart = cart;
      this.adoptCartQuantity();
      this.renderVariant();
    }

    // The stepper IS the cart line, so it never holds a number the cart does
    // not: every edit writes, and the snapshot is what it paints.
    adoptCartQuantity() {
      this.quantity = this.selected ? (quantityIn(this.cart, this.selected.id) ?? 0) : 0;
      this.paintQty();
    }

    // Positional match against the selects (their order mirrors
    // options_with_values); a partial selection resolves nothing.
    resolve() {
      if (this.variants.length === 1) return this.variants[0];
      if (this.selects.length === 0) return null;
      const values = this.selects.map((select) => select.value);
      if (values.some((value) => value === "")) return null;
      return (
        this.variants.find(
          (variant) =>
            Array.isArray(variant.options) &&
            variant.options.length === values.length &&
            variant.options.every((option, i) => option === values[i]),
        ) ?? null
      );
    }

    money(cents) {
      const label = this.dataset.moneyFormat || "";
      const locale = this.dataset.moneyLocale || "es-PE";
      const decimals = Number(this.dataset.moneyDecimals ?? 2);
      const amount = new Intl.NumberFormat(locale, {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      }).format(Number(cents) / 100);
      return [label, amount].filter((part) => part !== "").join(" ");
    }

    productPriceCents() {
      const raw = this.dataset.productPrice;
      if (raw === undefined || raw === "") return null;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : null;
    }

    quantityRule() {
      return toQuantityRule(this.selected?.quantity_rule);
    }

    renderGallery() {
      // Hidden prices ship no variant data, so the server-rendered gallery stands.
      if (this.variants.length === 0) return;
      const images = this.selected?.images ?? this.productImages;
      const key = images.join("\n");
      if (key === this.galleryKey) return;
      this.galleryKey = key;
      const rail = this.querySelector("[data-thumbs]");
      const template = this.querySelector("[data-thumb-template]");
      if (rail && template) {
        rail.replaceChildren(
          ...images.map((src, i) => {
            const thumb = template.content.firstElementChild.cloneNode(true);
            thumb.dataset.image = src;
            thumb.toggleAttribute("data-active", i === 0);
            thumb.setAttribute("aria-label", `Imagen ${i + 1}`);
            thumb.querySelector("img").src = src;
            return thumb;
          }),
        );
        rail.hidden = images.length < 2;
      }
      const main = this.querySelector("[data-main-image]");
      if (main) {
        if (images[0]) main.src = images[0];
        main.hidden = images.length === 0;
      }
      const placeholder = this.querySelector("[data-main-placeholder]");
      if (placeholder) placeholder.hidden = images.length > 0;
    }

    renderVariant() {
      this.renderGallery();
      const variant = this.selected;
      this.querySelector("riqra-subscribe")?.setAttribute("variant-id", variant ? variant.id : "");
      const show = (el, on) => {
        if (el) el.hidden = !on;
      };
      const tiers = variant && Array.isArray(variant.price_tiers) ? variant.price_tiers : [];
      const tier = activeTierFor(tiers, this.quantity);
      // The compare-at check measures against the variant's OWN price, never
      // displayPrice — that fallback is another variant's price, and comparing
      // to it invents a discount on a variant that cannot even be added.
      const variantPrice = variant ? ((tier ? tier.price : null) ?? variant.price ?? null) : null;
      const displayPrice = variantPrice ?? (variant ? this.productPriceCents() : null);
      const discounted = Boolean(
        variant && variantPrice != null && variant.compare_at_price != null && variant.compare_at_price > variantPrice,
      );

      show(this.querySelector("[data-compare-row]"), discounted);
      const compare = this.querySelector("[data-compare]");
      if (compare) compare.textContent = discounted ? this.money(variant.compare_at_price) : "";

      show(this.querySelector("[data-price-row]"), Boolean(variant && displayPrice != null));
      const price = this.querySelector("[data-price]");
      if (price) price.textContent = variant && displayPrice != null ? this.money(displayPrice) : "";

      const range = this.querySelector("[data-price-range]");
      const rangeAvailable = Boolean(range && range.hasAttribute("data-available"));
      show(range, !variant && rangeAvailable);
      show(
        this.querySelector("[data-price-unavailable]"),
        (variant && displayPrice == null) || (!variant && !rangeAvailable),
      );

      this.renderPoints(variant, tier);

      // Hidden prices ship no variant data, so the server-rendered rows stand.
      if (this.variants.length > 0) {
        const skuRow = this.querySelector("[data-sku-row]");
        if (skuRow) {
          const sku = variant ? variant.sku : null;
          skuRow.hidden = !sku;
          const skuEl = this.querySelector("[data-sku]");
          if (skuEl) skuEl.textContent = sku ?? "";
        }
        const stockRow = this.querySelector("[data-stock-row]");
        if (stockRow) {
          const stock = variant && variant.available ? this.variantStock[variant.id] : null;
          stockRow.hidden = typeof stock !== "string";
          const stockEl = this.querySelector("[data-stock]");
          if (stockEl) stockEl.textContent = typeof stock === "string" ? stock : "";
        }
      }

      // The list's ribbon text shows with or without a markdown; the store-wide
      // fallback label only on a markdown.
      const badge = this.querySelector("[data-pdp-badge]");
      const ribbonLabel = variant ? variant.ribbon_label : null;
      show(badge, Boolean(ribbonLabel) || discounted);
      if (badge) badge.textContent = ribbonLabel || badge.dataset.fallbackLabel || "";
      this.renderPriceTiers(variant, tier);
      const unavailable = variant ? !variant.available : this.allVariantsUnavailable;
      show(this.querySelector("[data-purchase-controls]"), !unavailable || this.quantity > 0);
      show(this.querySelector("[data-stock-unavailable]"), unavailable);
      show(
        this.querySelector("[data-select-hint]"),
        this.selects.length > 0 && !variant && !this.allVariantsUnavailable,
      );
      this.renderError();

      const rule = this.quantityRule();
      const ceiling = quantityRuleCeiling(rule);
      const hasPricedVariant = Boolean(variant && variant.price != null);
      const canIncrease =
        hasPricedVariant && !unavailable && (ceiling === null || this.quantity < ceiling);
      const minus = this.querySelector("[data-qty-minus]");
      if (minus) minus.disabled = this.busy || !hasPricedVariant || this.quantity === 0;
      const plus = this.querySelector("[data-qty-plus]");
      if (plus) plus.disabled = this.busy || !canIncrease;
      const input = this.querySelector("[data-qty-input]");
      if (input) input.disabled = this.busy || !hasPricedVariant;
      const limitHint = this.querySelector("[data-qty-limit-hint]");
      if (limitHint) {
        limitHint.textContent = quantityLimitHint(rule, this.quantity);
        limitHint.hidden = limitHint.textContent === "";
      }
    }

    // The server's text is for the whole product, bought once. A chosen option
    // says its own, at the price its quantity reaches. Subscribing can cost
    // less, so whoever picks it reads what that price gives.
    renderPoints(variant, tier) {
      const row = this.querySelector("[data-riqra-points]");
      const text = row?.querySelector("[data-points-text]");
      if (!text) return;
      this.productPoints ??= { text: text.textContent, hidden: row.hidden };
      const subscribing = this.querySelector('riqra-subscribe input[value="subscribed"]:checked');
      if (!variant && !subscribing) {
        text.textContent = this.productPoints.text;
        row.hidden = this.productPoints.hidden;
        return;
      }
      const given = subscribing
        ? (variant ? [variant] : this.variants).flatMap((each) => each.subscription_points ?? [])
        : [(tier ? tier.points : null) ?? variant.points ?? 0];
      const least = given.length > 0 ? Math.min(...given) : 0;
      const from = given.some((points) => points > least) ? "desde " : "";
      text.textContent = `Gana ${from}${formatPoints(least, this.dataset.moneyLocale || "es-PE")}`;
      row.hidden = least <= 0;
    }

    renderError() {
      const error = this.querySelector("[data-add-error]");
      if (!error) return;
      const message = this.errorMessage || "";
      error.textContent = message;
      error.hidden = message === "";
    }

    // Rows are server-rendered per variant (snippets/price-tiers-rows); this
    // only points the trigger at the current variant and records the rung the
    // quantity reaches, for the modal to mark after it clones.
    renderPriceTiers(variant, tier) {
      const source = this.querySelector("[data-tiers-source]");
      if (!source) return;
      const productTitle = this.dataset.productTitle || "";
      source.dataset.variantId = variant ? variant.id : "";
      source.dataset.tiersTitle =
        variant && variant.title ? `${productTitle} · ${variant.title}` : productTitle;
      source.dataset.activeMinQty = tier ? String(tier.min_qty) : "";
      // Every PDP template is variant-keyed, so an unresolved variant has no
      // ladder to offer — never fall back to another variant's rows.
      const hasLadder = Boolean(variant) && tierRowsTemplate(source) !== null;
      source.hidden = !hasLadder;
      if (!hasLadder) document.querySelector("origin-price-tiers")?.close();
    }

    async commit(quantity) {
      const variant = this.selected;
      const next = Math.max(0, quantity);
      if (!variant || variant.price == null || this.busy) return;
      if (next === this.quantity) {
        this.paintQty();
        return;
      }
      if (!variant.available && next > this.quantity) {
        this.errorMessage = OUT_OF_STOCK_MESSAGE;
        this.renderError();
        this.paintQty();
        return;
      }
      this.errorMessage = null;
      this.setBusy(true);
      try {
        const previous = this.quantity;
        const { ok, data } =
          previous === 0 ? await addToCart(variant.id, next) : await changeCart(variant.id, next);
        if (!ok) {
          this.errorMessage = cartErrorMessage(data);
          this.paintQty();
          return;
        }
        notifyCartChanged();
        // The notice announces what was added, so an edit announces its delta
        // and a decrease announces nothing.
        if (next > previous) notifyProductAdded(this.dataset.productTitle, next - previous);
      } finally {
        this.setBusy(false);
      }
    }

    // Steps by the rule's increment: from an empty line "+" adds the floor, and
    // a "−" that would land under it removes the line, the way "− at 1" does.
    step(direction) {
      const rule = this.quantityRule();
      if (direction > 0) {
        this.commit(snapQuantity(rule, this.quantity + rule.increment, "up"));
        return;
      }
      const next = this.quantity - rule.increment;
      this.commit(next < quantityRuleFloor(rule) ? 0 : next);
    }

    commitDraft() {
      const input = this.querySelector("[data-qty-input]");
      if (!input) return;
      const parsed = Number.parseInt(input.value, 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        this.paintQty();
        return;
      }
      // An add amount rounds up, as add.js rounds the resulting line.
      this.commit(parsed === 0 ? 0 : snapQuantity(this.quantityRule(), parsed, "up"));
    }

    setBusy(busy) {
      this.busy = busy;
      this.renderVariant();
    }

    paintQty() {
      const input = this.querySelector("[data-qty-input]");
      if (input) input.value = String(this.quantity);
    }

  }

  class OriginCardAdd extends HTMLElement {
    connectedCallback() {
      this.variantId = this.dataset.variantId || null;
      this.rule = datasetQuantityRule(this);
      this.qty = null;
      this.expanded = false;
      this.busy = false;
      this.errorMessage = null;
      this._addDisabled = this.querySelector("[data-card-add]")?.disabled ?? false;
      this._onDocPointerDown = (event) => {
        if (!this.contains(event.target)) this.setExpanded(false);
      };
      this._onCartChanged = () => this.sync();
      this._onPageShow = (event) => {
        if (event.persisted) this.sync();
      };
      this.addEventListener("click", (event) => {
        if (event.target.closest("[data-card-add]")) this.mutateAdd();
        else if (event.target.closest("[data-card-qty]")) this.setExpanded(true);
        else if (event.target.closest("[data-card-remove]")) this.mutateChange(0);
        else if (event.target.closest("[data-card-plus]")) {
          this.mutateChange(snapQuantity(this.rule, (this.qty ?? 0) + this.rule.increment, "up"));
        }
      });
      const input = this.querySelector("[data-card-input]");
      if (input) {
        input.addEventListener("input", () => {
          input.value = input.value.replace(/\D/g, "");
        });
        input.addEventListener("blur", () => this.commitDraft());
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter") input.blur();
        });
      }
      window.addEventListener(CART_CHANGED, this._onCartChanged);
      window.addEventListener("pageshow", this._onPageShow);
      // Hydrate "already in cart" from the shared snapshot — collapsed, showing
      // the quantity, like legacy. SSR renders the "+" circle; this only refines.
      this.sync();
    }

    disconnectedCallback() {
      clearTimeout(this._errorTimer);
      document.removeEventListener("pointerdown", this._onDocPointerDown);
      window.removeEventListener(CART_CHANGED, this._onCartChanged);
      window.removeEventListener("pageshow", this._onPageShow);
    }

    async sync() {
      if (!this.variantId) return;
      const generation = cartGeneration;
      const cart = await readCart();
      if (generation !== cartGeneration || !this.isConnected) return;
      this.qty = quantityIn(cart, this.variantId);
      if (this.qty == null) this.setExpanded(false);
      this.render();
    }

    async mutateAdd() {
      if (!this.variantId || this.busy) return;
      this.setError(null);
      this.setBusy(true);
      try {
        const quantity = quantityRuleFloor(this.rule);
        const { ok, data } = await addToCart(this.variantId, quantity);
        if (ok) {
          notifyCartChanged();
          notifyProductAdded(this.dataset.productTitle, quantity);
          await this.refreshQty();
          this.setExpanded(true);
        } else {
          this.setError(cartErrorMessage(data));
        }
      } finally {
        this.setBusy(false);
      }
    }

    async mutateChange(quantity) {
      if (!this.variantId || this.busy) return;
      this.setError(null);
      this.setBusy(true);
      try {
        const { ok, data } = await changeCart(this.variantId, quantity);
        if (ok) {
          notifyCartChanged();
          await this.refreshQty();
          if (this.qty == null) this.setExpanded(false);
        } else {
          this.setError(cartErrorMessage(data));
        }
      } finally {
        this.setBusy(false);
      }
    }

    async refreshQty() {
      const generation = cartGeneration;
      const cart = await readCart();
      if (generation !== cartGeneration) return;
      this.qty = quantityIn(cart, this.variantId);
      this.render();
    }

    commitDraft() {
      if (this.qty == null || this.busy) return;
      const input = this.querySelector("[data-card-input]");
      if (!input) return;
      const parsed = Number.parseInt(input.value, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        input.value = String(this.qty);
        return;
      }
      const quantity = snapQuantity(this.rule, parsed, "nearest");
      if (quantity === this.qty) input.value = String(this.qty);
      else this.mutateChange(quantity);
    }

    // The pill collapses on any click outside the widget (the legacy trigger).
    setExpanded(expanded) {
      if (this.expanded === expanded) return;
      this.expanded = expanded;
      if (expanded) document.addEventListener("pointerdown", this._onDocPointerDown);
      else document.removeEventListener("pointerdown", this._onDocPointerDown);
      this.render();
    }

    setBusy(busy) {
      this.busy = busy;
      for (const button of this.querySelectorAll("button")) {
        button.disabled = busy;
      }
      const add = this.querySelector("[data-card-add]");
      if (add && !busy) add.disabled = this._addDisabled;
      const input = this.querySelector("[data-card-input]");
      if (input) input.disabled = busy;
      // Re-derives the "+" cap the loop above just cleared.
      this.render();
    }

    setError(message) {
      clearTimeout(this._errorTimer);
      this.errorMessage = message || null;
      this.render();
      if (this.errorMessage) {
        this._errorTimer = setTimeout(() => {
          this.errorMessage = null;
          this.render();
        }, NOTICE_VISIBLE_MS);
      }
    }

    render() {
      const add = this.querySelector("[data-card-add]");
      const qtyButton = this.querySelector("[data-card-qty]");
      const pill = this.querySelector("[data-card-pill]");
      const input = this.querySelector("[data-card-input]");
      const error = this.querySelector("[data-card-error]");
      const inCart = this.qty != null;
      const hasError = Boolean(this.errorMessage);
      if (add) add.hidden = inCart || hasError;
      if (qtyButton) {
        qtyButton.hidden = !inCart || this.expanded || hasError;
        qtyButton.textContent = inCart ? String(this.qty) : "";
        qtyButton.setAttribute("aria-label", `En el carrito: ${this.qty ?? 0}. Editar cantidad`);
      }
      if (pill) pill.hidden = !inCart || !this.expanded || hasError;
      const plus = this.querySelector("[data-card-plus]");
      const ceiling = quantityRuleCeiling(this.rule);
      if (plus) plus.disabled = this.busy || (inCart && ceiling !== null && this.qty >= ceiling);
      if (input && document.activeElement !== input) input.value = inCart ? String(this.qty) : "";
      const limitHint = this.querySelector("[data-card-limit-hint]");
      if (limitHint) {
        limitHint.textContent = quantityLimitHint(this.rule, this.qty ?? 0);
        limitHint.hidden = !pill || pill.hidden || limitHint.textContent === "";
      }
      if (error) {
        error.textContent = this.errorMessage || "";
        error.hidden = !hasError;
      }
    }
  }

  class OriginCart extends HTMLElement {
    connectedCallback() {
      this.busy = false;
      if (this.hasAttribute("data-cart-dock") && !this.hasAttribute("data-editor-canvas")) this.connectDock();
      this.addEventListener("click", (event) => {
        const minus = event.target.closest("[data-line-minus]");
        const plus = event.target.closest("[data-line-plus]");
        const remove = event.target.closest("[data-line-remove]");
        const codeRemove = event.target.closest("[data-code-remove]");
        if (minus) this.stepLine(minus, -1);
        else if (plus) this.stepLine(plus, +1);
        else if (remove) this.stepLine(remove, null);
        else if (codeRemove) this.afterPendingQty((cart) => cart.code("removeCode", codeRemove.dataset.code));
        else if (event.target.closest("[data-use-current-prices]")) {
          this.afterPendingQty((cart) => cart.cartAction({ action: "useCurrentPrices" }, "[data-quotation-error]"));
        }
      });
      // Deferred one tick: a button click blurs the input first, firing
      // change — committing immediately would set busy before the click
      // dispatches and swallow it. The click path folds a same-line typed
      // value into its own write and commits any other pending edit first.
      this.addEventListener("change", (event) => {
        const input = event.target.closest("[data-line-qty]");
        if (!input) return;
        clearTimeout(this._qtyCommitTimer);
        this._pendingQty = input;
        this._qtyCommitTimer = setTimeout(() => {
          this._pendingQty = null;
          this.commitQty(input);
        }, 0);
      });
      this.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && event.target.closest("[data-line-qty]")) event.target.blur();
      });
      this.addEventListener("focusin", (event) => {
        if (event.target.closest("[data-line-qty]")) event.target.select();
      });
      this.querySelector("[data-code-form]")?.addEventListener("submit", (event) => {
        event.preventDefault();
        const input = this.querySelector("[data-code-input]");
        const code = input ? input.value.trim() : "";
        if (code !== "") this.afterPendingQty((cart) => cart.code("applyCode", code));
      });
    }

    // The dock follows writes made anywhere else on the page (cards, PDP).
    // Its own writes keep it busy while they notify, so it skips those.
    connectDock() {
      this._onCartChanged = () => {
        if (!this.busy) this.refresh(null);
      };
      this._onPageShow = (event) => {
        if (event.persisted) this.refresh(null);
      };
      window.addEventListener(CART_CHANGED, this._onCartChanged);
      window.addEventListener("pageshow", this._onPageShow);
      if (this.hasAttribute("data-cart-pending")) this.refresh(null);
    }

    disconnectedCallback() {
      if (!this._onCartChanged) return;
      window.removeEventListener(CART_CHANGED, this._onCartChanged);
      window.removeEventListener("pageshow", this._onPageShow);
    }

    stepLine(button, delta) {
      const variantId = button.dataset.variantId;
      const quantity = delta === null ? 0 : this.steppedQty(button, delta);
      this.afterPendingQty((cart) => cart.change(variantId, quantity), variantId);
    }

    // Steps by the line's increment; a decrease that would land under the floor
    // removes the line, the way "− at 1" always has.
    steppedQty(button, direction) {
      const input = this.lineInput(button);
      const rule = datasetQuantityRule(input);
      const current = this.lineQty(button);
      if (direction > 0) return this.snapLineQty(input, current + rule.increment, "up");
      const next = current - rule.increment;
      return next < quantityRuleFloor(rule) ? 0 : next;
    }

    // A pending typed edit on the acting line is folded into the action
    // (lineQty already read it); one on any other line is committed first —
    // otherwise the busy guard or the section refresh would discard it. The
    // action then runs on the live element the refresh swapped in.
    async afterPendingQty(action, foldedVariantId) {
      const pending = this._pendingQty;
      clearTimeout(this._qtyCommitTimer);
      this._pendingQty = null;
      if (pending && pending.dataset.variantId !== foldedVariantId) {
        await this.commitQty(pending);
        const live = document.querySelector(`origin-cart[data-section-id="${this.dataset.sectionId}"]`);
        if (live && live !== this) {
          action(live);
          return;
        }
      }
      action(this);
    }

    setBusy(busy) {
      this.busy = busy;
      this.setAttribute("aria-busy", String(busy));
      for (const button of this.querySelectorAll("button")) {
        // A stepper capped at the line's stock stays disabled when the busy
        // state lifts without a section refresh (a failed write).
        button.disabled = busy || button.hasAttribute("data-at-stock-limit");
      }
      for (const input of this.querySelectorAll("[data-line-qty], [data-code-input]")) {
        input.disabled = busy;
      }
    }

    // Only a whole number commits: stripping non-digits would fabricate a
    // quantity (1.5 → 15), so anything else reverts to the server value.
    typedQty(input) {
      const value = input.value.trim();
      return /^\d+$/.test(value) ? Number(value) : null;
    }

    // Typed quantities commit on blur/Enter. Empty, malformed or unchanged input reverts
    // to the server-rendered value; 0 removes the line, matching the − button.
    commitQty(input) {
      const current = Number(input.defaultValue);
      const typed = this.typedQty(input);
      if (typed === null) {
        input.value = input.defaultValue;
        return;
      }
      const quantity = typed === 0 ? 0 : this.snapLineQty(input, typed, "nearest");
      if (quantity === current) {
        input.value = String(current);
        return;
      }
      return this.change(input.dataset.variantId, quantity);
    }

    // Lands a quantity on the line's rule grid, capped at the highest multiple
    // its stock allows — the server snaps the same way.
    snapLineQty(input, quantity, mode) {
      const stock = input ? Number(input.dataset.stockAvailable) : Number.NaN;
      const available = Number.isFinite(stock) && stock > 0 ? stock : null;
      return snapQuantity(datasetQuantityRule(input), quantity, mode, available);
    }

    lineInput(button) {
      return button.parentElement?.querySelector("[data-line-qty]") ?? null;
    }

    // A typed-but-uncommitted value wins over the server-rendered count when
    // a stepper button on the same line is clicked right after editing. Snapped
    // by the rule only: capping at stock here would start from the ceiling and
    // turn a "−" on an over-stock line into a delete.
    lineQty(button) {
      const input = this.lineInput(button);
      const typed = input ? this.typedQty(input) : null;
      if (typed === null) return Number(button.dataset.quantity);
      return typed === 0 ? 0 : snapQuantity(datasetQuantityRule(input), typed, "nearest");
    }

    async change(variantId, quantity) {
      if (this.busy || !variantId) return;
      this.setBusy(true);
      const error = this.querySelector("[data-cart-error]");
      if (error) error.hidden = true;
      const { ok, data } = await changeCart(variantId, Math.max(0, quantity));
      notifyCartChanged();
      await this.refresh(ok ? null : cartErrorMessage(data));
    }

    code(action, code) {
      if (!code) return;
      return this.cartAction({ action, code }, "[data-code-error]");
    }

    // Promotion codes and quotation pricing share the app's cart endpoint.
    // Rejections render beside the action; successful writes refresh the section.
    async cartAction(body, errorSelector) {
      if (this.busy) return;
      this.setBusy(true);
      const errorEl = this.querySelector(errorSelector);
      if (errorEl) errorEl.hidden = true;
      const { ok, data } = await cartWrite("/api/cart", body);
      if (!ok || data?.ok !== true) {
        this.setBusy(false);
        if (errorEl) {
          errorEl.textContent = cartErrorMessage(data);
          errorEl.hidden = false;
        }
        return;
      }
      notifyCartChanged();
      await this.refresh(null);
    }

    // Re-render the whole section from the server: the fragment is the
    // authoritative cart. The swapped-in <origin-cart> upgrades on insert.
    // The dock renders from "/" because it shows on pages the Section
    // Rendering API cannot resolve (account, CMS pages).
    async refresh(errorMessage) {
      const id = this.dataset.sectionId;
      const generation = cartGeneration;
      const startedIdle = !this.busy;
      try {
        if (!id) throw new Error("no section id");
        const path = this.dataset.refreshPath || location.pathname + location.search;
        const html = await fetchSectionFragment(id, path);
        // Swapped out mid-fetch: the wrapper now holds its successor, which
        // owns its own renders and may be mid-write.
        if (!this.isConnected) return;
        // A cart write landed mid-fetch, so this render is older than the cart.
        // An idle dock already started a refresh for that write; a busy one
        // skipped it and must render again itself.
        if (generation !== cartGeneration) {
          if (this.busy) return this.refresh(errorMessage);
          return;
        }
        // A write started on this element mid-fetch; its own refresh will
        // render the result, and swapping now would re-enable stale steppers.
        if (startedIdle && this.busy) return;
        const wrapper = document.getElementById(`riqra-section-${id}`);
        if (!wrapper) throw new Error("no wrapper");
        wrapper.outerHTML = html;
        if (errorMessage) {
          const swapped = document.getElementById(`riqra-section-${id}`);
          const error = swapped?.querySelector("[data-cart-error]");
          if (error) {
            error.textContent = errorMessage;
            error.hidden = false;
          }
        }
      } catch {
        // Reloading resyncs the cart page, but would yank the shopper off
        // whatever page the dock sits beside.
        if (!errorMessage && !this.hasAttribute("data-cart-dock")) {
          location.reload();
          return;
        }
        this.setBusy(false);
        const error = this.querySelector("[data-cart-error]");
        if (error) {
          error.textContent = errorMessage || cartErrorMessage(null);
          error.hidden = false;
        }
      }
    }
  }

  class OriginResults extends HTMLElement {
    connectedCallback() {
      this.loading = false;
      this.addEventListener("click", (event) => {
        if (event.target.closest("[data-filters-toggle]")) {
          const panel = this.querySelector("[data-filters-panel]");
          if (panel) {
            panel.classList.toggle("hidden");
            panel.classList.toggle("block");
          }
          return;
        }
        const more = event.target.closest("[data-load-more]");
        if (more) {
          event.preventDefault();
          this.loadMore(more);
        }
      });
      this.addEventListener("change", (event) => {
        const select = event.target.closest("[data-sort-select]");
        if (select && select.value) location.assign(select.value);
      });
    }

    // Fetch the next page's section fragment and append its grid children —
    // the anchor's href stays a real link, so no-JS falls back to navigation.
    async loadMore(anchor) {
      if (this.loading) return;
      this.loading = true;
      const error = this.querySelector("[data-load-error]");
      if (error) error.hidden = true;
      const original = anchor.textContent;
      anchor.textContent = "Cargando…";
      anchor.classList.add("opacity-60", "pointer-events-none");
      try {
        const id = this.dataset.sectionId;
        const url = new URL(anchor.getAttribute("href"), location.origin);
        const html = await fetchSectionFragment(id, url.pathname + url.search);
        const parsed = document.createElement("div");
        parsed.innerHTML = html;
        const grid = this.querySelector("[data-results-grid]");
        const nextGrid = parsed.querySelector("[data-results-grid]");
        if (grid && nextGrid) grid.append(...nextGrid.children);
        const nextAnchor = parsed.querySelector("[data-load-more]");
        anchor.textContent = original;
        anchor.classList.remove("opacity-60", "pointer-events-none");
        if (nextAnchor) anchor.setAttribute("href", nextAnchor.getAttribute("href"));
        else this.querySelector("[data-load-more-wrap]")?.remove();
      } catch {
        anchor.textContent = original;
        anchor.classList.remove("opacity-60", "pointer-events-none");
        if (error) error.hidden = false;
      } finally {
        this.loading = false;
      }
    }
  }

  // Cart→checkout upsell modal. Intercepts the checkout CTA (delegated, so a cart
  // section re-render keeps working), shows the server-rendered suggested list
  // once per visit, and hides items already in the cart before opening.
  class OriginSuggestedModal extends HTMLElement {
    connectedCallback() {
      this.overlay = this.querySelector("[data-suggested-overlay]");
      this._checkoutUrl = this.dataset.checkoutUrl || "/checkout";
      this._onEscape = () => this.close();
      this._onDocClick = (event) => {
        const cta = event.target.closest("[data-cart-checkout]");
        if (cta) {
          this.onCheckoutClick(event, cta);
          return;
        }
        if (event.target.closest("[data-suggested-continue], [data-suggested-checkout]")) this.proceed();
        else if (event.target.closest("[data-suggested-close]")) this.close();
        else if (event.target === this.overlay) this.close();
      };
      document.addEventListener("click", this._onDocClick);
    }

    disconnectedCallback() {
      document.removeEventListener("click", this._onDocClick);
      removeEscapeHandler(this._onEscape);
      unlockScroll(this);
    }

    async onCheckoutClick(event, cta) {
      // Second press this visit: let it through and re-arm for the next visit.
      if (sessionStorage.getItem(SUGGESTED_SEEN)) {
        sessionStorage.removeItem(SUGGESTED_SEEN);
        return;
      }
      event.preventDefault();
      const eligible = await this.pruneCartItems();
      if (eligible === 0) {
        location.assign(cta.getAttribute("href") || this._checkoutUrl);
        return;
      }
      sessionStorage.setItem(SUGGESTED_SEEN, "1");
      this.open();
    }

    // Hide cards for products already in the cart; return how many remain. Match
    // by product id (not variant) so a multi-variant product the shopper already
    // added is excluded regardless of which variant is in the cart.
    async pruneCartItems() {
      const cart = await readCart();
      const items = cart && Array.isArray(cart.items) ? cart.items : [];
      const inCart = new Set(items.map((item) => String(item.product_id)));
      let visible = 0;
      for (const card of this.querySelectorAll("[data-suggested-card]")) {
        const productId = card.getAttribute("data-product-id");
        const hide = productId != null && inCart.has(String(productId));
        card.hidden = hide;
        if (!hide) visible += 1;
      }
      const empty = this.querySelector("[data-suggested-empty]");
      if (empty) empty.hidden = visible !== 0;
      return visible;
    }

    open() {
      if (!this.overlay) return;
      this.overlay.hidden = false;
      lockScroll(this);
      pushEscapeHandler(this._onEscape);
    }

    close() {
      if (!this.overlay || this.overlay.hidden) return;
      this.overlay.hidden = true;
      unlockScroll(this);
      removeEscapeHandler(this._onEscape);
    }

    proceed() {
      sessionStorage.removeItem(SUGGESTED_SEEN);
      location.assign(this._checkoutUrl);
    }
  }

  // Promotional popup (sections/popup.liquid). The frequency gate keys on the
  // section id + creative URL, so swapping the image re-shows a dismissed popup.
  // The shown mark is written on open (not close): a shopper who navigates away
  // without dismissing still counts as having seen it. In design mode the overlay
  // follows the editor selection and gating/persistence are skipped entirely.
  class OriginPopup extends HTMLElement {
    connectedCallback() {
      this.overlay = this.querySelector("[data-popup-overlay]");
      if (!this.overlay) return;
      this._onEscape = () => this.close();
      this._onClick = (event) => {
        // A link opening in a new tab would leave the popup up behind it.
        if (event.target.closest("[data-popup-close], a") || event.target === this.overlay) this.close();
      };
      this.addEventListener("click", this._onClick);
      if (this.hasAttribute("data-design-mode")) {
        this._stopEditorSelection = onEditorSelection(this, (selected) => {
          this.overlay.hidden = !selected;
        });
        return;
      }
      if (!this.shouldShow()) return;
      this._timer = setTimeout(() => this.open(), Number(this.dataset.delayMs) || 0);
    }

    disconnectedCallback() {
      clearTimeout(this._timer);
      this.removeEventListener("click", this._onClick);
      removeEscapeHandler(this._onEscape);
      unlockScroll(this);
      this._stopEditorSelection?.();
    }

    // sessionStorage for the per-session frequency, localStorage for the timed
    // ones. Storage access is wrapped: Safari private mode throws on write.
    store() {
      return this.dataset.frequency === "session" ? sessionStorage : localStorage;
    }

    storageKey() {
      return `riqra:popup:${this.dataset.popupId || ""}`;
    }

    shouldShow() {
      const frequency = this.dataset.frequency || "day";
      if (frequency === "always") return true;
      let entry = null;
      try {
        entry = JSON.parse(this.store().getItem(this.storageKey()) || "null");
      } catch {}
      if (!entry || entry.src !== this.dataset.src) return true;
      if (frequency === "session") return false;
      const maxAgeMs = (frequency === "week" ? 7 : 1) * 24 * 60 * 60 * 1000;
      return Date.now() - entry.shownAt > maxAgeMs;
    }

    open() {
      if (!this.overlay) return;
      // Another overlay (drawer/nav/modal) is up: wait for it to close instead
      // of opening invisibly underneath it — the popup has the lowest z-index,
      // and deferring keeps the Escape stack in visual order.
      if (escapeHandlers.length > 0) {
        this._timer = setTimeout(() => this.open(), 500);
        return;
      }
      this.overlay.hidden = false;
      lockScroll(this);
      pushEscapeHandler(this._onEscape);
      try {
        this.store().setItem(
          this.storageKey(),
          JSON.stringify({ shownAt: Date.now(), src: this.dataset.src || "" }),
        );
      } catch {}
    }

    close() {
      if (!this.overlay || this.overlay.hidden) return;
      this.overlay.hidden = true;
      unlockScroll(this);
      removeEscapeHandler(this._onEscape);
    }
  }

  // Cookie consent bar. Server renders it hidden; it shows until a click on
  // accept persists consent (localStorage, one flag for the whole shop), after
  // which no page shows it again. Design mode shows it while its section is
  // selected in the editor and never touches storage. Storage access is
  // wrapped: Safari private mode throws.
  class OriginCookieBanner extends HTMLElement {
    connectedCallback() {
      this.banner = this.querySelector("[data-cookie-banner]");
      if (!this.banner) return;
      this.querySelector("[data-cookie-accept]")?.addEventListener("click", () => this.accept());
      if (this.hasAttribute("data-design-mode")) {
        this._stopEditorSelection = onEditorSelection(this, (selected) => {
          this.banner.hidden = !selected;
        });
        return;
      }
      let accepted = false;
      try {
        accepted = !!localStorage.getItem("riqra:cookie-consent");
      } catch {}
      // Reveal on a timer, not during parse: custom elements upgrade before
      // the storefront hydrates the section container, and mutating `hidden`
      // that early makes hydration flag the server HTML as mismatched.
      if (!accepted) this._timer = setTimeout(() => this.show(), 500);
    }

    disconnectedCallback() {
      clearTimeout(this._timer);
      this._stopEditorSelection?.();
    }

    show() {
      this.banner.hidden = false;
    }

    accept() {
      this.banner.hidden = true;
      if (this.hasAttribute("data-design-mode")) return;
      try {
        localStorage.setItem("riqra:cookie-consent", JSON.stringify({ acceptedAt: Date.now() }));
      } catch {}
    }
  }

  // PDP favorite toggle. Server renders the current state (data-favorited);
  // clicks POST to /favorites/toggle.js and flip it from the response. A 401
  // means no usable session (guest or expired) — send them to sign in.
  class OriginFavorite extends HTMLElement {
    connectedCallback() {
      this._busy = false;
      this.querySelector("[data-fav-toggle]")?.addEventListener("click", () => this.toggle());
    }

    async toggle() {
      if (this._busy) return;
      this._busy = true;
      try {
        let res;
        try {
          res = await fetch("/favorites/toggle.js", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: this.dataset.productId }),
          });
        } catch {
          return;
        }
        if (res.status === 401) {
          window.location.href = "/signin";
          return;
        }
        let data = null;
        try {
          data = await res.json();
        } catch {}
        if (res.ok && data) {
          this.toggleAttribute("data-favorited", !!data.favorited);
          this.querySelector("[data-fav-toggle]")?.setAttribute("aria-pressed", String(!!data.favorited));
        }
      } finally {
        this._busy = false;
      }
    }
  }

  // Product reviews (snippets/product-reviews.liquid). «Ver más reseñas» loads
  // the next ten from /reviews.js and fills a copy of the list's template for
  // each. The form posts there too. A guest is asked to sign in, and the draft
  // waits in sessionStorage to fill the form when they come back. A saved
  // review reloads the page, which renders it from the server, and the thank
  // you survives the reload in sessionStorage.

  // The platform can keep the header band stuck to the top of the window, so
  // the reviews scroll in under it, not behind it: from the summary's #reviews
  // link, after signing in and after a save.
  function stickyBandHeight() {
    for (let el = document.querySelector("header"); el; el = el.parentElement) {
      if (getComputedStyle(el).position === "sticky") return el.getBoundingClientRect().height;
    }
    return 0;
  }

  function readSession(key) {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeSession(key, value) {
    try {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
    } catch {}
  }

  class OriginReviews extends HTMLElement {
    connectedCallback() {
      this.form = this.querySelector("[data-review-form]");
      this.more = this.querySelector("[data-review-more]");
      this.draftKey = `riqra:review-draft:${this.dataset.productId}`;
      this.flashKey = `riqra:review-flash:${this.dataset.productId}`;
      // In the store's zone, like the reviews the server rendered.
      this.dateFormat = new Intl.DateTimeFormat("es", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        timeZone: this.dataset.timeZone || undefined,
      });
      this.querySelector("[data-review-open]")?.addEventListener("click", () => this.openForm());
      this.querySelector("[data-review-cancel]")?.addEventListener("click", () => this.closeForm());
      this.form?.addEventListener("submit", (event) => {
        event.preventDefault();
        this.submit();
      });
      this.more?.addEventListener("click", () => this.loadMore());
      this.style.scrollMarginTop = `${stickyBandHeight() + 24}px`;
      this.showFlash();
      this.restoreDraft();
    }

    openForm() {
      if (!this.form) return;
      this.form.hidden = false;
      this.querySelector("[data-review-open]")?.setAttribute("hidden", "");
    }

    // Cancelling drops the draft a guest left before signing in, too.
    closeForm() {
      if (!this.form) return;
      this.form.hidden = true;
      this.querySelector("[data-review-open]")?.removeAttribute("hidden");
      writeSession(this.draftKey, null);
    }

    showError(name, message) {
      const slot = this.querySelector(`[data-review-error="${name}"]`);
      if (!slot) return;
      slot.textContent = message;
      slot.hidden = !message;
    }

    async submit() {
      if (this._busy || !this.form) return;
      const rating = Number(this.form.querySelector("input[name=rating]:checked")?.value ?? 0);
      const body = this.form.querySelector("textarea[name=body]")?.value.trim() ?? "";
      this.showError("rating", rating ? "" : "Elige de 1 a 5 estrellas");
      this.showError("body", body ? "" : "Escribe tu reseña");
      this.showError("form", "");
      const signin = this.querySelector("[data-review-signin]");
      if (signin) signin.hidden = true;
      if (!rating || !body) return;

      const button = this.querySelector("[data-review-submit]");
      this._busy = true;
      if (button) button.disabled = true;
      try {
        let res;
        try {
          res = await fetch(this.dataset.reviewsUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ product_id: this.dataset.productId, rating, body }),
          });
        } catch {
          this.showError("form", "No pudimos enviar tu reseña. Revisa tu conexión e inténtalo de nuevo.");
          return;
        }
        if (res.status === 401) {
          writeSession(this.draftKey, JSON.stringify({ rating, body }));
          this.askToSignIn();
          return;
        }
        let data = null;
        try {
          data = await res.json();
        } catch {}
        if (!res.ok || !data?.review) {
          this.showError("form", data?.description || "No pudimos publicar tu reseña. Inténtalo de nuevo.");
          return;
        }
        writeSession(this.draftKey, null);
        writeSession(
          this.flashKey,
          data.review.status === "published"
            ? "¡Gracias! Tu reseña ya está publicada."
            : "Gracias. La tienda revisará tu reseña antes de publicarla.",
        );
        window.location.reload();
      } finally {
        this._busy = false;
        if (button) button.disabled = false;
      }
    }

    // Sign-in sends the shopper back to these reviews, where the draft waits.
    askToSignIn() {
      const panel = this.querySelector("[data-review-signin]");
      const link = panel?.querySelector("[data-review-signin-link]");
      if (!panel || !link) return;
      const back = `${window.location.pathname}${window.location.search}#reviews`;
      link.href = `${this.dataset.signinUrl}?redirect=${encodeURIComponent(back)}`;
      panel.hidden = false;
    }

    restoreDraft() {
      const saved = readSession(this.draftKey);
      if (!saved) return;
      // No form: the customer already reviewed this product.
      if (!this.form) {
        writeSession(this.draftKey, null);
        return;
      }
      let draft = null;
      try {
        draft = JSON.parse(saved);
      } catch {}
      if (!draft) return;
      const star = this.form.querySelector(`input[name=rating][value="${Number(draft.rating)}"]`);
      if (star) star.checked = true;
      const textarea = this.form.querySelector("textarea[name=body]");
      if (textarea && typeof draft.body === "string") textarea.value = draft.body;
      this.openForm();
      this.scrollIntoView({ block: "start" });
    }

    showFlash() {
      const message = readSession(this.flashKey);
      if (!message) return;
      writeSession(this.flashKey, null);
      const flash = this.querySelector("[data-review-flash]");
      if (!flash) return;
      flash.textContent = message;
      flash.hidden = false;
      this.querySelector("[data-review-own]")?.setAttribute("hidden", "");
      this.scrollIntoView({ block: "start" });
    }

    async loadMore() {
      if (this._loading || !this.more) return;
      this._loading = true;
      this.more.disabled = true;
      const error = this.querySelector("[data-review-more-error]");
      try {
        const query = new URLSearchParams({
          product_id: this.dataset.productId,
          after: this.more.dataset.after || "",
        });
        let data = null;
        try {
          const res = await fetch(`${this.dataset.reviewsUrl}?${query}`);
          if (res.ok) data = await res.json();
        } catch {}
        if (!Array.isArray(data?.reviews)) {
          if (error) {
            error.textContent = "No pudimos cargar más reseñas. Inténtalo de nuevo.";
            error.hidden = false;
          }
          return;
        }
        if (error) error.hidden = true;
        const list = this.querySelector("[data-review-list]");
        for (const review of data.reviews) list?.append(this.reviewItem(review));
        const last = data.reviews[data.reviews.length - 1];
        if (data.has_next_page && last?.cursor) {
          this.more.dataset.after = last.cursor;
        } else {
          this.more.remove();
          this.more = null;
        }
      } finally {
        this._loading = false;
        if (this.more) this.more.disabled = false;
      }
    }

    reviewItem(review) {
      const item = this.querySelector("[data-review-template]").content.firstElementChild.cloneNode(true);
      item.querySelector("[data-stars]").setAttribute("aria-label", `${review.rating} de 5 estrellas`);
      item.querySelector("[data-stars-fill]").style.width = `${review.rating * 20}%`;
      item.querySelector("[data-review-author]").textContent = review.author;
      item.querySelector("[data-review-verified]").hidden = !review.verified_buyer;
      const date = item.querySelector("[data-review-date]");
      date.setAttribute("datetime", review.created_at);
      date.textContent = this.dateFormat.format(new Date(review.created_at));
      item.querySelector("[data-review-body]").textContent = review.body;
      return item;
    }
  }

  // Shared "Compra más, paga menos" dialog (snippets/price-tiers-modal.liquid).
  // Holds no product data: it clones the rows of whichever [data-tiers-source]
  // opened it, so the row markup has a single home, in liquid.
  class OriginPriceTiers extends HTMLElement {
    connectedCallback() {
      this.overlay = this.querySelector("[data-tiers-overlay]");
      this.target = this.querySelector("[data-tiers-target]");
      this._onEscape = () => this.close();
      this._onClick = (event) => {
        if (event.target.closest("[data-tiers-close]") || event.target === this.overlay) this.close();
      };
      this.addEventListener("click", this._onClick);
    }

    disconnectedCallback() {
      this.removeEventListener("click", this._onClick);
      removeEscapeHandler(this._onEscape);
      unlockScroll(this);
    }

    open(source) {
      if (!this.overlay || !this.target) return;
      const template = tierRowsTemplate(source);
      if (!template) return;
      this.target.replaceChildren(template.content.cloneNode(true));
      this.setHeading(source.dataset.tiersTitle || "");
      // Cards leave this unset: their price is server-rendered at qty 1 and
      // marking a rung would claim a quantity the card never resolved.
      const activeMinQty = Number(source.dataset.activeMinQty);
      if (activeMinQty > 0) highlightTierRows(this.target, activeMinQty);
      this.overlay.hidden = false;
      lockScroll(this);
      pushEscapeHandler(this._onEscape);
    }

    // One dialog serves the whole page, so what it is about comes from the
    // trigger. Untitled, it falls back to heading with the promise itself.
    setHeading(title) {
      const heading = this.querySelector("[data-tiers-heading]");
      if (heading) heading.textContent = title || "Compra más, paga menos";
      const subheading = this.querySelector("[data-tiers-subheading]");
      if (subheading) subheading.hidden = !title;
      const dialog = this.querySelector("[data-tiers-dialog]");
      if (dialog) {
        dialog.setAttribute(
          "aria-label",
          title ? `${title} — Compra más, paga menos` : "Compra más, paga menos",
        );
      }
    }

    close() {
      if (!this.overlay || this.overlay.hidden) return;
      this.overlay.hidden = true;
      unlockScroll(this);
      removeEscapeHandler(this._onEscape);
    }
  }

  // One dialog serves every trigger on the page, so opening is delegated rather
  // than wired per card.
  document.addEventListener("click", (event) => {
    const source = event.target.closest?.("[data-tiers-open]")?.closest("[data-tiers-source]");
    if (source) document.querySelector("origin-price-tiers")?.open(source);
  });

  // Defining upgrades the elements already on the page, and the product form
  // closes the tiers dialog from its first render, so the dialog must be
  // upgraded before the form is.
  customElements.define("origin-price-tiers", OriginPriceTiers);
  customElements.define("origin-drawer", OriginDrawer);
  customElements.define("origin-cart-notice", OriginCartNotice);
  customElements.define("origin-nav", OriginNav);
  customElements.define("origin-scroller", OriginScroller);
  customElements.define("origin-slideshow", OriginSlideshow);
  customElements.define("origin-product-form", OriginProductForm);
  customElements.define("origin-card-add", OriginCardAdd);
  customElements.define("origin-cart", OriginCart);
  customElements.define("origin-results", OriginResults);
  customElements.define("origin-suggested-modal", OriginSuggestedModal);
  customElements.define("origin-popup", OriginPopup);
  customElements.define("origin-cookie-banner", OriginCookieBanner);
  customElements.define("origin-favorite", OriginFavorite);
  customElements.define("origin-reviews", OriginReviews);
})();
