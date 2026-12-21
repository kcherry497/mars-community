// Minimal DOM stand-in for rendering tests (no DOM library is installed and
// none may be added). It implements only what dom.ts/render.ts touch:
// createElement, attributes, children, events, a few properties, and
// querySelector(All) for ".class" / "tag" selectors.

type Listener = (ev: FakeEvent) => void;

export interface FakeEvent {
  type: string;
  target: FakeElement;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

export class FakeElement {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  private text = "";
  private readonly listeners = new Map<string, Listener[]>();
  disabled = false;
  value = "";
  files: unknown[] | null = null;
  readonly style: Record<string, string> = {};
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  innerHTMLValue = "";
  /** Every click() on any element, in order (anchors used for downloads included). */
  static clicks: FakeElement[] = [];

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  // ----- attributes / reflected properties -----
  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }
  hasAttribute(k: string): boolean {
    return this.attributes.has(k);
  }
  removeAttribute(k: string): void {
    this.attributes.delete(k);
  }
  get hidden(): boolean {
    return this.attributes.has("hidden");
  }
  set hidden(v: boolean) {
    if (v) this.attributes.set("hidden", "");
    else this.attributes.delete("hidden");
  }
  get src(): string {
    return this.attributes.get("src") ?? "";
  }
  set src(v: string) {
    this.attributes.set("src", v);
  }
  get href(): string {
    return this.attributes.get("href") ?? "";
  }
  set href(v: string) {
    this.attributes.set("href", v);
  }
  get title(): string {
    return this.attributes.get("title") ?? "";
  }
  set title(v: string) {
    this.attributes.set("title", v);
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(v: string) {
    this.attributes.set("class", v);
  }
  get classList() {
    const get = (): string[] => this.className.split(/\s+/).filter(Boolean);
    const set = (c: string[]): void => this.setAttribute("class", c.join(" "));
    return {
      contains: (c: string) => get().includes(c),
      add: (c: string) => set([...new Set([...get(), c])]),
      remove: (c: string) => set(get().filter((x) => x !== c)),
      toggle: (c: string) => (get().includes(c) ? set(get().filter((x) => x !== c)) : set([...get(), c])),
    };
  }
  set innerHTML(v: string) {
    this.children = [];
    this.innerHTMLValue = v;
    this.text = "";
  }
  get innerHTML(): string {
    return this.innerHTMLValue;
  }
  get textContent(): string {
    return this.text + this.innerHTMLValue.replace(/<[^>]*>/g, "") + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.innerHTMLValue = "";
    this.text = v;
  }

  // ----- tree -----
  append(...nodes: Array<FakeElement | string>): void {
    for (const n of nodes) {
      const el = typeof n === "string" ? textNode(n) : n;
      el.parent?.removeChild(el);
      el.parent = this;
      this.children.push(el);
    }
  }
  removeChild(el: FakeElement): void {
    this.children = this.children.filter((c) => c !== el);
    el.parent = null;
  }
  remove(): void {
    this.parent?.removeChild(this);
  }
  replaceWith(n: FakeElement): void {
    const p = this.parent;
    if (!p) return;
    n.parent?.removeChild(n);
    const i = p.children.indexOf(this);
    p.children[i] = n;
    n.parent = p;
    this.parent = null;
  }
  replaceChildren(...nodes: Array<FakeElement | string>): void {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.text = "";
    this.innerHTMLValue = "";
    this.append(...nodes);
  }
  get isConnected(): boolean {
    let n: FakeElement | null = this;
    while (n) {
      if (n === fakeDocument.body) return true;
      n = n.parent;
    }
    return false;
  }
  private matches(sel: string): boolean {
    return sel.startsWith(".") ? this.classList.contains(sel.slice(1)) : this.tagName === sel.toUpperCase();
  }
  querySelectorAll(sel: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (e: FakeElement): void => {
      for (const c of e.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }

  // ----- events -----
  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  /** `init` adds event fields such as `key` (keydown) or `clipboardData` (paste). */
  dispatch(type: string, init: Record<string, unknown> = {}): FakeEvent {
    const ev: FakeEvent = {
      ...init,
      type,
      target: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
    return ev;
  }
  click(): void {
    FakeElement.clicks.push(this);
    this.dispatch("click");
  }
  focus(): void {}
  select(): void {}
}

function textNode(s: string): FakeElement {
  const t = new FakeElement("#text");
  t.textContent = s;
  return t;
}

export const fakeDocument = {
  body: new FakeElement("body"),
  createElement: (tag: string) => new FakeElement(tag),
};

export interface FakeWindow {
  opener: unknown;
  location: { href: string };
  closed: boolean;
  close(): void;
}

/** Records IntersectionObserver use; `reveal(el)` simulates scrolling el into view. */
export class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly observed = new Set<FakeElement>();
  constructor(private readonly cb: (entries: Array<{ target: FakeElement; isIntersecting: boolean }>) => void) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(el: FakeElement): void {
    this.observed.add(el);
  }
  unobserve(el: FakeElement): void {
    this.observed.delete(el);
  }
  disconnect(): void {
    this.observed.clear();
  }
  static reveal(el: FakeElement): void {
    for (const io of FakeIntersectionObserver.instances) if (io.observed.has(el)) io.cb([{ target: el, isIntersecting: true }]);
  }
}

export interface DomEnv {
  opened: FakeWindow[];
  restore(): void;
}

/** Installs the fake globals; call restore() in afterEach. */
export function installFakeDom(opts: { intersectionObserver?: boolean } = {}): DomEnv {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>(["document", "window", "requestAnimationFrame", "IntersectionObserver"].map((k) => [k, g[k]]));
  const opened: FakeWindow[] = [];
  fakeDocument.body.replaceChildren();
  FakeElement.clicks = [];
  FakeIntersectionObserver.instances = [];
  g.document = fakeDocument;
  g.window = {
    open: () => {
      const w: FakeWindow = {
        opener: {},
        location: { href: "about:blank" },
        closed: false,
        close() {
          this.closed = true;
        },
      };
      opened.push(w);
      return w;
    },
  };
  g.requestAnimationFrame = (cb: (t: number) => void) => {
    cb(0);
    return 0;
  };
  g.IntersectionObserver = opts.intersectionObserver ? FakeIntersectionObserver : undefined;
  return {
    opened,
    restore() {
      for (const [k, v] of saved) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

/** Lets pending promise chains (fetch → blob URL → DOM update) settle. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}
