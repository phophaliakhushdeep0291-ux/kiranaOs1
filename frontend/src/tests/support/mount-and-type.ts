import * as React from "react";

/**
 * Mount a real component and type into it, one key at a time, without a DOM.
 *
 * The decimal bug lives BETWEEN keystrokes: "0." is parsed, stored as 0, and the
 * box is redrawn as "0" before the "2" arrives. Nothing that renders once, or
 * hands a handler the finished string, can see it. This project has no DOM test
 * library, so this runs function components on React's own hook dispatcher,
 * keeps their state between renders, and redraws after every key.
 *
 * What a box shows after a redraw follows the browser, as measured in Chrome:
 *  - a text box always takes the `value` it is given;
 *  - a number box reports "1." as "1" and a lone "." as "", and React leaves its
 *    text alone while `node.value == value`, except that a 0 is written over an
 *    empty box.
 */

type Hook = Record<string, unknown>;
type AnyProps = Record<string, any>;
export interface Host { tag: string; props: AnyProps; path: string }

const internals = (React as unknown as {
  __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: { ReactCurrentDispatcher: { current: unknown } };
}).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

const reported = (props: AnyProps, text: string) => (props.type === "number" ? text.replace(/\.$/, "") : text);

const changed = (a?: readonly unknown[], b?: readonly unknown[]) =>
  !a || !b || a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]));

export function mount(element: React.ReactElement) {
  const instances = new Map<string, Hook[]>();
  const boxes = new Map<string, string>();
  let hosts: Host[] = [];
  let dirty = false;

  function render() {
    for (let pass = 0; pass < 50; pass += 1) {
      dirty = false;
      hosts = [];
      const seen = new Set<string>();
      const effects: Array<() => void> = [];
      walk(element, "root", seen, effects);
      for (const [path, hooks] of instances) {
        if (seen.has(path)) continue;
        hooks.forEach((hook) => (hook.cleanup as (() => void) | undefined)?.());
        instances.delete(path);
      }
      const drawn = new Set(hosts.map((host) => host.path));
      for (const path of boxes.keys()) if (!drawn.has(path)) boxes.delete(path);
      effects.forEach((run) => run());
      if (!dirty) return;
    }
    throw new Error("component never settled");
  }

  function walk(node: any, path: string, seen: Set<string>, effects: Array<() => void>): void {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((child, index) => walk(child, `${path}/${child?.key ?? index}`, seen, effects));
      return;
    }
    const { type, props } = node;
    if (typeof type === "string") {
      hosts.push({ tag: type, props, path });
      walk(props.children, path, seen, effects);
      return;
    }
    const component = typeof type === "function" ? type : type?.render ?? type?.type;
    if (typeof component !== "function") { walk(props?.children, path, seen, effects); return; }
    const own = `${path}<${component.displayName ?? component.name}>`;
    seen.add(own);
    const hooks = instances.get(own) ?? [];
    instances.set(own, hooks);
    const previous = internals.ReactCurrentDispatcher.current;
    internals.ReactCurrentDispatcher.current = dispatcher(hooks, effects);
    let output: unknown;
    try { output = component(props, node.ref ?? null); } finally { internals.ReactCurrentDispatcher.current = previous; }
    walk(output, own, seen, effects);
  }

  function dispatcher(hooks: Hook[], effects: Array<() => void>) {
    let cursor = 0;
    const slot = (create: () => Hook) => (hooks[cursor++] ??= create());
    const useMemo = (make: () => unknown, deps?: readonly unknown[]) => {
      const hook = slot(() => ({}));
      if (changed(hook.deps as never, deps)) { hook.value = make(); hook.deps = deps; }
      return hook.value;
    };
    const useEffect = (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const hook = slot(() => ({}));
      if (!changed(hook.deps as never, deps)) return;
      hook.deps = deps;
      effects.push(() => { (hook.cleanup as (() => void) | undefined)?.(); hook.cleanup = effect(); });
    };
    return {
      useState: (initial: unknown) => {
        const hook = slot(() => {
          const created: Hook = { value: typeof initial === "function" ? initial() : initial };
          created.set = (next: unknown) => {
            const value = typeof next === "function" ? next(created.value) : next;
            if (!Object.is(value, created.value)) { created.value = value; dirty = true; }
          };
          return created;
        });
        return [hook.value, hook.set];
      },
      useRef: (current: unknown) => slot(() => ({ current })),
      useId: () => slot(() => ({ id: `id${instances.size}-${cursor}` })).id,
      useContext: (context: { _currentValue: unknown }) => context._currentValue,
      useCallback: (callback: unknown, deps?: readonly unknown[]) => useMemo(() => callback, deps),
      useMemo, useEffect, useLayoutEffect: useEffect,
      useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
      useDebugValue: () => undefined,
    };
  }

  const all = (match: (host: Host) => boolean) => hosts.filter(match);
  function get(match: (host: Host) => boolean): Host {
    const host = hosts.find(match);
    if (!host) throw new Error("nothing on screen matches");
    return host;
  }

  /** The text a box shows once React has finished redrawing it. */
  function shown(match: (host: Host) => boolean): string {
    const { path, props } = get(match);
    const text = boxes.get(path);
    if (props.type !== "number" || text === undefined) return String(props.value ?? "");
    const value = reported(props, text);
    // eslint-disable-next-line eqeqeq -- the loose comparison IS React's rule
    const rewrite = (props.value === 0 && value === "") || value != props.value;
    return rewrite ? String(props.value ?? "") : text;
  }

  function enter(match: (host: Host) => boolean, text: string) {
    const { path, props } = get(match);
    boxes.set(path, text);
    const value = reported(props, text);
    props.onChange({ target: { value }, currentTarget: { value } });
    render();
    boxes.set(path, shown(match));
  }

  render();
  return {
    all, get, shown,
    /** Select what is there and type over it: each later key lands after whatever the box then shows. */
    retype(match: (host: Host) => boolean, text: string) {
      [...text].forEach((key, index) => enter(match, index === 0 ? key : shown(match) + key));
    },
    /** Replace the whole contents in one event, as clearing or pasting does. */
    replace: enter,
    blur(match: (host: Host) => boolean) {
      const host = get(match);
      host.props.onBlur?.({ target: { value: shown(match) } });
      boxes.delete(host.path);
      render();
    },
    click(match: (host: Host) => boolean) { get(match).props.onClick(); render(); },
    /** Let promises (a load, a save) settle and redraw. */
    async settle() {
      for (let turn = 0; turn < 5; turn += 1) { await new Promise((resolve) => setTimeout(resolve, 0)); render(); }
    },
  };
}
