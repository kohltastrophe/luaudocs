// @vitest-environment happy-dom
/**
 * Behavioral & DOM tests for `route-transitions.ts`: path normalization,
 * Shared Axis X vs Fade Through classification, popstate history tracking,
 * pager click hints, WAAPI sidebar pill FLIP, hash clipping, and error recovery.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	classifyRouteTransition,
	computeContentClipTop,
	installRouteTransitions,
	normalizeRoutePath,
	runAppearanceTransition,
	type RouterLike,
} from "../../templates/runtime/layout";

afterEach(() => {
	document.body.innerHTML = "";
	document.documentElement.removeAttribute("data-vt");
	document.documentElement.removeAttribute("data-vt-layout");
	document.documentElement.removeAttribute("data-vt-sidebar");
	document.documentElement.removeAttribute("data-vt-nav-pill");
	document.documentElement.style.cssText = "";
});

describe("installRouteTransitions", () => {
	it("normalizes paths (including empty, index, query, hash, trailing slash) and classifies Shared Axis X vs Fade Through", () => {
		expect(normalizeRoutePath("")).toBe("/");
		expect(normalizeRoutePath("   ")).toBe("/");
		expect(normalizeRoutePath("/guide/index.html#intro")).toBe("/guide");
		expect(normalizeRoutePath("/api/Flux.html?tab=1")).toBe("/api/Flux");
		expect(normalizeRoutePath("/guide/getting-started/")).toBe("/guide/getting-started");
		expect(normalizeRoutePath("/")).toBe("/");
		// Malformed URL scheme triggers catch fallback cleanly
		expect(normalizeRoutePath("http://[bad/guide.html?x=1#y")).toBe("http://[bad/guide");

		const sidebar = ["/guide/getting-started", "/guide/configuration", "/guide/deploying"];
		expect(
			classifyRouteTransition("/guide/getting-started", "/guide/configuration", "forward"),
		).toBe("route-forward");
		expect(
			classifyRouteTransition("/guide/configuration", "/guide/getting-started", "backward"),
		).toBe("route-backward");
		expect(
			classifyRouteTransition("/guide/getting-started", "/guide/deploying", null, sidebar),
		).toBe("route-forward");
		expect(
			classifyRouteTransition("/guide/deploying", "/guide/getting-started", null, sidebar),
		).toBe("route-backward");
		expect(classifyRouteTransition("/guide/getting-started", "/api/Flux", null, sidebar)).toBe(
			"route-fade",
		);
	});

	it("is a safe no-op in SSR hosts without document or window", () => {
		const router: RouterLike = {};
		const dispose = installRouteTransitions(router, {});
		expect(router.onAfterPageLoad).toBeUndefined();
		expect(() => dispose()).not.toThrow();
	});

	it("handles sidebar, pager clicks (prev/next/ignored), cross-section, and popstate (back/forward/unknown)", async () => {
		const attrs = new Map<string, string>();
		const seenTypes: string[] = [];
		const listeners = new Map<string, Set<(event: unknown) => void>>();
		const loc = { pathname: "/guide/getting-started.html" };
		let finishTransition!: () => void;

		const router: RouterLike = { route: { path: "/guide/getting-started.html" } };
		const sidebarHrefs = [
			"/guide/getting-started.html",
			"/guide/configuration.html",
			"/guide/deploying.html",
		];

		const dispose = installRouteTransitions(router, {
			document: {
				documentElement: {
					getAttribute: (k) => attrs.get(k) ?? null,
					setAttribute: (k, v) => {
						attrs.set(k, v);
					},
					removeAttribute: (k) => {
						attrs.delete(k);
					},
				},
				querySelectorAll: () => sidebarHrefs.map((href) => ({ getAttribute: () => href })),
				startViewTransition: (cb) => {
					seenTypes.push(attrs.get("data-vt") ?? "");
					const updateDone = Promise.resolve(cb());
					const finished = new Promise<void>((resolve) => {
						finishTransition = resolve;
					});
					return { ready: Promise.resolve(), finished: updateDone.then(() => finished) };
				},
			},
			window: {
				innerWidth: 1280,
				innerHeight: 800,
				location: loc,
				matchMedia: () => ({ matches: false }),
				addEventListener: (type, fn) => {
					if (!listeners.has(type)) listeners.set(type, new Set());
					listeners.get(type)!.add(fn);
				},
				removeEventListener: (type, fn) => {
					listeners.get(type)?.delete(fn);
				},
			},
		});

		const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
		const fire = (type: string, ev: unknown = {}) => {
			for (const fn of listeners.get(type) ?? []) fn(ev);
		};
		const nav = async (to: string) => {
			await router.onAfterPageLoad!(to);
			await router.onAfterRouteChange!(to);
			finishTransition();
			await flush();
		};

		// 1. Sidebar forward move
		await nav("/guide/configuration.html");
		expect(attrs.has("data-vt")).toBe(false);

		// 2. Non-pager clicks, missing hrefs, and pager-link without prev/next safely clear hint
		fire("click", { target: { closest: () => null } });
		fire("click", {
			target: {
				closest: () => ({
					classList: { contains: (c: string) => c === "pager-link" },
					getAttribute: () => null,
				}),
			},
		});
		fire("click", {
			target: {
				closest: () => ({
					classList: { contains: (c: string) => c === "pager-link" },
					getAttribute: () => "/api/Flux.html",
				}),
			},
		});
		// Cross-section jump -> Fade Through
		await nav("/api/Flux.html");

		// 3. Browser back (popstate) -> backward, then forward (popstate) -> forward, then unknown -> backward
		loc.pathname = "/guide/configuration.html";
		fire("popstate");
		await nav("/guide/configuration.html");

		loc.pathname = "/api/Flux.html";
		fire("popstate");
		await nav("/api/Flux.html");

		loc.pathname = "/changelog";
		fire("popstate");
		await nav("/changelog");

		// Empty pathname popstate is ignored
		loc.pathname = "";
		fire("popstate");

		// 4. Pager next click -> forward, pager prev click -> backward
		fire("click", {
			target: {
				closest: () => ({
					classList: { contains: (c: string) => c === "pager-link" || c === "next" },
					getAttribute: () => "/guide/deploying.html",
				}),
			},
		});
		await nav("/guide/deploying.html");

		fire("click", {
			target: {
				closest: () => ({
					classList: { contains: (c: string) => c === "pager-link" || c === "prev" },
					getAttribute: () => "/guide/getting-started.html",
				}),
			},
		});
		await nav("/guide/getting-started.html");

		// 5. Same-path hash navigation is skipped
		await router.onAfterPageLoad!("/guide/getting-started.html#section");
		expect(attrs.has("data-vt")).toBe(false);
		expect(seenTypes).toEqual([
			"route-forward",
			"route-fade",
			"route-backward",
			"route-forward",
			"route-backward",
			"route-forward",
			"route-backward",
		]);

		dispose();
		expect(router.onAfterPageLoad).toBeUndefined();
		expect(router.onAfterRouteChange).toBeUndefined();
	});

	it("skips route transitions under prefers-reduced-motion and handles missing location via router.route.path", async () => {
		let calls = 0;
		const router: RouterLike = { route: { path: "/guide/getting-started.html" } };
		const dispose = installRouteTransitions(router, {
			document: {
				startViewTransition: (cb) => {
					calls += 1;
					return { ready: Promise.resolve(cb()) };
				},
			},
			window: {
				innerWidth: 1280,
				innerHeight: 800,
				matchMedia: () => ({ matches: true }),
			},
		});
		await router.onAfterPageLoad!("/api/Flux.html");
		await router.onAfterRouteChange!("/api/Flux.html");
		expect(calls).toBe(0);
		dispose();

		// When neither location nor route.path is provided, initial path is null -> first navigation is skipped
		const bareRouter: RouterLike = {};
		const disposeBare = installRouteTransitions(bareRouter, {
			document: {
				startViewTransition: (cb) => {
					calls += 1;
					return { ready: Promise.resolve(cb()) };
				},
			},
			window: { innerWidth: 1280, innerHeight: 800, matchMedia: () => ({ matches: false }) },
		});
		await bareRouter.onAfterPageLoad!("/api/");
		await bareRouter.onAfterRouteChange!("/api/");
		expect(calls).toBe(0);
		disposeBare();
	});

	it("tracks layout parity, sidebar pill vs swap state, hash scrolling (valid, empty, malformed), and stale cleanups", async () => {
		const attrs = new Map<string, string>();
		let hasSidebar = true;
		let sidebarHrefs = ["/guide/getting-started.html", "/guide/configuration.html"];
		const scrolledIds: string[] = [];
		const finishQueue: Array<() => void> = [];

		const router: RouterLike = { route: { path: "/guide/getting-started.html" } };
		const dispose = installRouteTransitions(router, {
			document: {
				documentElement: {
					getAttribute: (k) => attrs.get(k) ?? null,
					setAttribute: (k, v) => {
						attrs.set(k, v);
					},
					removeAttribute: (k) => {
						attrs.delete(k);
					},
				},
				querySelector: (sel) => (sel === ".VPNavBar.has-sidebar" && hasSidebar ? {} : null),
				querySelectorAll: () => sidebarHrefs.map((href) => ({ getAttribute: () => href })),
				getElementById: (id) => ({
					scrollIntoView: () => {
						scrolledIds.push(id);
					},
				}),
				startViewTransition: (cb) => {
					const updateDone = Promise.resolve(cb());
					const finished = new Promise<void>((resolve) => {
						finishQueue.push(resolve);
					});
					return { ready: Promise.resolve(), finished: updateDone.then(() => finished) };
				},
			},
			window: {
				innerWidth: 1280,
				innerHeight: 800,
				location: { pathname: "/guide/getting-started.html" },
				matchMedia: () => ({ matches: false }),
			},
		});
		const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

		// 1. Same sidebar section + hash target -> same layout + same sidebar + hash scroll
		await router.onAfterPageLoad!("/guide/configuration.html#site-options");
		expect(attrs.get("data-vt-layout")).toBe("same");
		expect(attrs.get("data-vt-sidebar")).toBe("same");
		await router.onAfterRouteChange!("/guide/configuration.html#site-options");
		expect(scrolledIds).toEqual(["site-options"]);

		// 2. Rapid navigation before #1 finishes: stale #1 cleanup must NOT clear #2 attributes
		await router.onAfterPageLoad!("/api/Flux.html#");
		expect(attrs.has("data-vt-sidebar")).toBe(false);
		sidebarHrefs = ["/api/index.html", "/api/Flux.html"];
		await router.onAfterRouteChange!("/api/Flux.html#");
		expect(attrs.get("data-vt")).toBe("route-fade");
		expect(attrs.get("data-vt-sidebar")).toBe("swap");
		finishQueue.shift()!(); // Finish stale transition #1
		await flush();
		expect(attrs.get("data-vt")).toBe("route-fade");
		finishQueue.shift()!(); // Finish active transition #2
		await flush();
		expect(attrs.has("data-vt")).toBe(false);

		// 3. Malformed percent-encoded hash does not throw
		await router.onAfterPageLoad!("/api/index.html#%E0%A4%A");
		await router.onAfterRouteChange!("/api/index.html#%E0%A4%A");
		finishQueue.shift()!();
		await flush();

		// 4. Sidebar -> Home layout change clears data-vt-layout and data-vt-sidebar
		await router.onAfterPageLoad!("/");
		hasSidebar = false;
		sidebarHrefs = [];
		await router.onAfterRouteChange!("/");
		expect(attrs.has("data-vt-layout")).toBe(false);
		expect(attrs.has("data-vt-sidebar")).toBe(false);
		finishQueue.shift()!();
		await flush();

		dispose();
	});

	it("skips initial boot route hydration even when VitePress starts route.path at /", async () => {
		let vtCalls = 0;
		const router: RouterLike = { route: { path: "/", component: null } };
		const dispose = installRouteTransitions(router, {
			document: {
				startViewTransition: (cb) => {
					vtCalls += 1;
					return { ready: Promise.resolve(cb()) };
				},
			},
			window: {
				innerWidth: 1440,
				innerHeight: 900,
				location: { pathname: "/guide/getting-started" },
				matchMedia: () => ({ matches: false }),
			},
		});

		await router.onAfterPageLoad!("/guide/getting-started");
		await router.onAfterRouteChange!("/guide/getting-started");
		expect(vtCalls).toBe(0);

		await router.onAfterPageLoad!("/404");
		await router.onAfterRouteChange!("/404");
		expect(vtCalls).toBe(0);

		router.route!.component = {};
		await router.onAfterPageLoad!("/api/");
		await router.onAfterRouteChange!("/api/");
		expect(vtCalls).toBe(1);

		dispose();
	});

	it("uses siteData sidebar config (object, array, non-root base, catch-all /) before old snapshot", async () => {
		const attrs = new Map<string, string>();
		const preSnapshotSidebar: Array<string | null> = [];
		let hasSidebar = true;
		let sidebarHrefs = ["/repo/guide/getting-started"];
		const siteData = {
			value: {
				base: "/repo/",
				themeConfig: {
					sidebar: {
						"/guide/": [{ text: "Guide" }],
						"/api/": [{ text: "API" }],
						"/empty/": [],
					} as unknown,
				},
			},
		};
		const router: RouterLike = {
			route: { path: "/repo/guide/getting-started", component: {} },
		};
		const dispose = installRouteTransitions(
			router,
			{
				document: {
					documentElement: {
						getAttribute: (k) => attrs.get(k) ?? null,
						setAttribute: (k, v) => {
							attrs.set(k, v);
						},
						removeAttribute: (k) => {
							attrs.delete(k);
						},
					},
					querySelector: (sel) =>
						sel === ".VPNavBar.has-sidebar" && hasSidebar ? {} : null,
					querySelectorAll: () =>
						sidebarHrefs.map((href) => ({ getAttribute: () => href })),
					startViewTransition: (cb) => {
						preSnapshotSidebar.push(attrs.get("data-vt-sidebar") ?? null);
						return { ready: Promise.resolve(cb()), finished: Promise.resolve() };
					},
				},
				window: {
					innerWidth: 1440,
					innerHeight: 900,
					location: { pathname: "/repo/guide/getting-started" },
					matchMedia: () => ({ matches: false }),
				},
			},
			siteData,
		);

		// Non-root base: /repo/guide/... -> /repo/api/ resolves to "swap"
		await router.onAfterPageLoad!("/repo/api/");
		sidebarHrefs = ["/repo/api/"];
		await router.onAfterRouteChange!("/repo/api/");

		// Leaving sidebar to empty sidebar entry -> null
		await router.onAfterPageLoad!("/repo/empty/page");
		hasSidebar = false;
		sidebarHrefs = [];
		await router.onAfterRouteChange!("/repo/empty/page");

		// Array sidebar: non-root page gets "swap", root "/repo" gets null
		siteData.value.themeConfig.sidebar = [{ text: "All" }];
		await router.onAfterPageLoad!("/repo/guide/a");
		hasSidebar = true;
		sidebarHrefs = ["/repo/guide/a"];
		await router.onAfterRouteChange!("/repo/guide/a");
		await router.onAfterPageLoad!("/repo/guide/b");
		sidebarHrefs = ["/repo/guide/b"];
		await router.onAfterRouteChange!("/repo/guide/b");
		await router.onAfterPageLoad!("/repo/");
		hasSidebar = false;
		sidebarHrefs = [];
		await router.onAfterRouteChange!("/repo/");

		// Catch-all "/" sidebar config still treats Home "/" as a unified exit, not a sidebar swap
		siteData.value.base = "/";
		siteData.value.themeConfig.sidebar = { "/": [{ text: "Docs" }] };
		await router.onAfterPageLoad!("/docs/intro");
		hasSidebar = true;
		sidebarHrefs = ["/docs/intro"];
		await router.onAfterRouteChange!("/docs/intro");
		await router.onAfterPageLoad!("/");
		hasSidebar = false;
		sidebarHrefs = [];
		await router.onAfterRouteChange!("/");

		expect(preSnapshotSidebar).toEqual(["swap", null, null, "swap", null, null, null]);
		dispose();
	});

	it("starts transition in onBeforeRouteChange in dev, respects false cancellation, and skips duplicate start", async () => {
		const attrs = new Map<string, string>();
		let vtCalls = 0;
		let allowNav = false;
		let resolveFinished!: () => void;
		const finished = new Promise<void>((resolve) => {
			resolveFinished = resolve;
		});
		const prevBefore = () => allowNav;
		const router: RouterLike = {
			route: { path: "/guide/getting-started", component: {} },
			onBeforeRouteChange: prevBefore,
		};
		const dispose = installRouteTransitions(router, {
			document: {
				documentElement: {
					getAttribute: (k) => attrs.get(k) ?? null,
					setAttribute: (k, v) => {
						attrs.set(k, v);
					},
					removeAttribute: (k) => {
						attrs.delete(k);
					},
				},
				querySelector: (sel) => (sel === ".VPNavBar.has-sidebar" ? {} : null),
				querySelectorAll: () =>
					["/guide/getting-started", "/guide/how-it-works"].map((href) => ({
						getAttribute: () => href,
					})),
				startViewTransition: (cb) => {
					vtCalls += 1;
					return { ready: Promise.resolve(cb()), finished };
				},
			},
			window: {
				innerWidth: 1440,
				innerHeight: 900,
				location: { pathname: "/guide/getting-started" },
				matchMedia: () => ({ matches: false }),
			},
		});

		// Cancelled navigation does not start a View Transition
		expect(await router.onBeforeRouteChange!("/guide/how-it-works")).toBe(false);
		expect(vtCalls).toBe(0);

		allowNav = true;
		await router.onBeforeRouteChange!("/guide/how-it-works");
		expect(vtCalls).toBe(1);

		// onAfterPageLoad must not start a second transition while the dev transition is pending.
		await router.onAfterPageLoad!("/guide/how-it-works");
		expect(vtCalls).toBe(1);
		await router.onAfterRouteChange!("/guide/how-it-works");
		resolveFinished();
		await finished;

		dispose();
		expect(router.onBeforeRouteChange).toBe(prevBefore);
	});

	it("cleans up on expected transition.ready rejection and keeps narrow (<960px) viewports in root mode", async () => {
		const attrs = new Map<string, string>();
		const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
		const router: RouterLike = { route: { path: "/guide/getting-started", component: {} } };
		const dispose = installRouteTransitions(router, {
			document: {
				documentElement: {
					getAttribute: (k) => attrs.get(k) ?? null,
					setAttribute: (k, v) => attrs.set(k, v),
					removeAttribute: (k) => attrs.delete(k),
				},
				querySelector: (sel) => (sel === ".VPNavBar.has-sidebar" ? {} : null),
				querySelectorAll: () =>
					["/guide/getting-started", "/guide/configuration"].map((href) => ({
						getAttribute: () => href,
					})),
				startViewTransition: (cb) => {
					void cb();
					return { ready: Promise.reject(abortErr) };
				},
			},
			window: {
				innerWidth: 820,
				innerHeight: 1024,
				location: { pathname: "/guide/getting-started" },
				matchMedia: () => ({ matches: false }),
			},
		});

		await router.onAfterPageLoad!("/guide/configuration");
		await new Promise((r) => setTimeout(r, 0));
		expect(attrs.has("data-vt")).toBe(false);
		expect(attrs.has("data-vt-sidebar")).toBe(false);

		// Narrow (<960px) route change with sidebar stays in root mode (clears data-vt-sidebar)
		const narrowAttrs = new Map<string, string>();
		const narrowRouter: RouterLike = {
			route: { path: "/guide/getting-started", component: {} },
		};
		const disposeNarrow = installRouteTransitions(narrowRouter, {
			document: {
				documentElement: {
					getAttribute: (k) => narrowAttrs.get(k) ?? null,
					setAttribute: (k, v) => narrowAttrs.set(k, v),
					removeAttribute: (k) => narrowAttrs.delete(k),
				},
				querySelector: (sel) => (sel === ".VPNavBar.has-sidebar" ? {} : null),
				querySelectorAll: () =>
					["/guide/getting-started", "/guide/configuration"].map((href) => ({
						getAttribute: () => href,
					})),
				startViewTransition: (cb) => ({
					ready: Promise.resolve(cb()),
					finished: Promise.resolve(),
				}),
			},
			window: {
				innerWidth: 820,
				innerHeight: 1024,
				location: { pathname: "/guide/getting-started" },
				matchMedia: () => ({ matches: false }),
			},
		});
		await narrowRouter.onAfterPageLoad!("/guide/configuration");
		await narrowRouter.onAfterRouteChange!("/guide/configuration");
		expect(narrowAttrs.has("data-vt-sidebar")).toBe(false);
		disposeNarrow();
		dispose();
	});

	it("handles sidebar pill FLIP (small jump, large jump, zero delta, expected animate errors, and unexpected rethrow)", async () => {
		const styleProps = new Map<string, string>();
		const events: string[] = [];
		const animateOpts: Array<{ duration: number; easing: string }> = [];
		let pillTop = 104;
		let animateImpl: () => unknown = () => ({
			pause: () => events.push("pause"),
			play: () => events.push("play"),
			cancel: () => events.push("cancel"),
		});
		let resolveReady!: () => void;
		let resolveFinished!: () => void;
		const resetDeferred = () => {
			const ready = new Promise<void>((resolve) => {
				resolveReady = resolve;
			});
			const finished = new Promise<void>((resolve) => {
				resolveFinished = resolve;
			});
			return { ready, finished };
		};
		let deferred = resetDeferred();

		const router: RouterLike = { route: { path: "/guide/a", component: {} } };
		const dispose = installRouteTransitions(router, {
			document: {
				documentElement: {
					setAttribute: () => {},
					removeAttribute: () => {},
					style: {
						setProperty: (k, v) => styleProps.set(k, v),
						removeProperty: (k) => styleProps.delete(k),
					},
				},
				querySelector: (sel) => {
					if (sel === ".VPNavBar.has-sidebar") return {};
					if (sel === ".VPNavBar")
						return {
							getBoundingClientRect: () => ({ top: 0, bottom: 64, height: 64 }),
						};
					if (sel === ".VPDoc > .container > .content") {
						return { getBoundingClientRect: () => ({ top: -488 }) };
					}
					if (sel === ".VPSidebar .VPSidebarItem.is-active > .item > .link") {
						return {
							getBoundingClientRect: () => ({ top: pillTop }),
							animate: (
								_kf: Record<string, string[]>,
								opts: { duration: number; easing: string },
							) => {
								animateOpts.push({ duration: opts.duration, easing: opts.easing });
								return animateImpl();
							},
						};
					}
					return null;
				},
				querySelectorAll: () =>
					["/guide/a", "/guide/b", "/guide/c", "/guide/d", "/guide/e"].map((href) => ({
						getAttribute: () => href,
					})),
				startViewTransition: (cb) => {
					void cb();
					return deferred;
				},
			},
			window: {
				innerWidth: 1440,
				innerHeight: 900,
				scrollY: 600,
				location: { pathname: "/guide/a" },
				matchMedia: () => ({ matches: false }),
			},
		});

		// 1. Small jump (136px) -> spatial spring (420ms), paused until transition.ready
		await router.onAfterPageLoad!("/guide/b");
		expect(styleProps.get("--m3-vt-scroll-y")).toBe("600px");
		expect(styleProps.get("--m3-vt-clip-top")).toBe("552px");
		pillTop = 240;
		await router.onAfterRouteChange!("/guide/b");
		expect(events).toEqual(["pause"]);
		expect(animateOpts[0]!.duration).toBe(420);
		resolveReady();
		await deferred.ready;
		await Promise.resolve();
		expect(events).toEqual(["pause", "play"]);
		resolveFinished();
		await deferred.finished;
		await Promise.resolve();
		expect(styleProps.has("--m3-vt-clip-top")).toBe(false);

		// 2. Large jump (>180px) -> critically damped effects curve (320ms)
		deferred = resetDeferred();
		await router.onAfterPageLoad!("/guide/c");
		pillTop = 500;
		await router.onAfterRouteChange!("/guide/c");
		expect(animateOpts[1]!.duration).toBe(320);
		resolveReady();
		resolveFinished();
		await deferred.finished;

		// 3. Zero delta (<1px) skips animate
		deferred = resetDeferred();
		await router.onAfterPageLoad!("/guide/d");
		await router.onAfterRouteChange!("/guide/d");
		expect(animateOpts).toHaveLength(2);
		resolveReady();
		resolveFinished();
		await deferred.finished;

		// 4. Expected WAAPI errors (TypeError, NotSupportedError) are swallowed
		for (const err of [
			new TypeError("pseudoElement unsupported"),
			Object.assign(new Error("not supported"), { name: "NotSupportedError" }),
		]) {
			animateImpl = () => {
				throw err;
			};
			deferred = resetDeferred();
			await router.onAfterPageLoad!("/guide/a");
			pillTop += 80;
			await expect(router.onAfterRouteChange!("/guide/a")).resolves.toBeUndefined();
			resolveReady();
			resolveFinished();
			await deferred.finished;
			deferred = resetDeferred();
			await router.onAfterPageLoad!("/guide/b");
			pillTop -= 80;
			await router.onAfterRouteChange!("/guide/b");
			resolveReady();
			resolveFinished();
			await deferred.finished;
		}

		// 5. Unexpected error in animate() is rethrown
		animateImpl = () => {
			throw new RangeError("boom");
		};
		deferred = resetDeferred();
		await router.onAfterPageLoad!("/guide/e");
		pillTop += 80;
		await expect(router.onAfterRouteChange!("/guide/e")).rejects.toThrow("boom");
		resolveReady();
		resolveFinished();

		dispose();
	});

	it("computeContentClipTop accounts for sticky VPLocalNav and missing content element", () => {
		const clip = computeContentClipTop(
			{
				querySelector: (sel) => {
					if (sel === ".VPNavBar")
						return {
							getBoundingClientRect: () => ({ top: 0, bottom: 64, height: 64 }),
						};
					if (sel === ".VPLocalNav")
						return {
							getBoundingClientRect: () => ({ top: 64, bottom: 112, height: 48 }),
						};
					if (sel === ".VPDoc > .container > .content")
						return { getBoundingClientRect: () => ({ top: -440 }) };
					return null;
				},
			},
			600,
		);
		expect(clip).toBe(552);
		expect(computeContentClipTop({}, 0)).toBe(0);
		expect(computeContentClipTop({}, 250)).toBe(250);
	});

	it("aligns --m3-vt-old-y and clips --m3-vt-new-clip-top on cross-page hash navigation", async () => {
		const styleProps = new Map<string, string>();
		let scrollY = 0;
		let contentTop = 160;
		let resolveFinished!: () => void;
		const finished = new Promise<void>((r) => {
			resolveFinished = r;
		});
		const router: RouterLike = {};
		const link = (href: string) => ({ getAttribute: () => href });

		const dispose = installRouteTransitions(router, {
			document: {
				documentElement: {
					setAttribute: () => {},
					removeAttribute: () => {},
					style: {
						setProperty: (k, v) => styleProps.set(k, v),
						removeProperty: (k) => styleProps.delete(k),
					},
				},
				querySelector: (sel) => {
					if (sel === ".VPNavBar.has-sidebar") return {};
					if (sel === ".VPNavBar")
						return {
							getBoundingClientRect: () => ({ top: 0, bottom: 64, height: 64 }),
						};
					if (sel === ".VPLocalNav")
						return {
							getBoundingClientRect: () => ({ top: 64, bottom: 112, height: 48 }),
						};
					if (sel === ".VPDoc > .container > .content")
						return { getBoundingClientRect: () => ({ top: contentTop }) };
					return null;
				},
				querySelectorAll: () => [
					link("/guide/getting-started"),
					link("/guide/configuration"),
				],
				getElementById: (id) =>
					id === "styling"
						? {
								scrollIntoView: () => {
									scrollY = 5127;
									contentTop = -4967;
								},
							}
						: null,
				startViewTransition: (cb) => {
					void cb();
					return { ready: Promise.resolve(), finished };
				},
			},
			window: {
				innerWidth: 1100,
				innerHeight: 800,
				get scrollY() {
					return scrollY;
				},
				location: { pathname: "/guide/getting-started" },
				matchMedia: () => ({ matches: false }),
			},
		});

		await router.onAfterPageLoad!("/guide/configuration#styling");
		expect(styleProps.get("--m3-vt-clip-top")).toBe("0px");

		await router.onAfterRouteChange!("/guide/configuration#styling");
		expect(styleProps.get("--m3-vt-old-y")).toBe("5127px");
		expect(styleProps.get("--m3-vt-new-clip-top")).toBe("5079px");

		resolveFinished();
		await finished;
		await Promise.resolve();
		expect(styleProps.has("--m3-vt-old-y")).toBe(false);
		expect(styleProps.has("--m3-vt-new-clip-top")).toBe(false);
		dispose();
	});

	it("replays mid-transition clicks on underlying links/buttons (route & appearance) and skips safely", async () => {
		const attrs = new Map<string, string>();
		const listeners = new Map<string, Set<(event: unknown) => void>>();
		const skipped: string[] = [];
		const replayed: string[] = [];
		const finishQueue: Array<() => void> = [];
		let hitEl: { closest?: (sel: string) => unknown } | null = null;

		const router: RouterLike = { route: { path: "/guide/getting-started" } };
		const doc = {
			documentElement: {
				getAttribute: (k: string) => attrs.get(k) ?? null,
				setAttribute: (k: string, v: string) => {
					attrs.set(k, v);
				},
				removeAttribute: (k: string) => {
					attrs.delete(k);
				},
			},
			elementFromPoint: () => hitEl,
			startViewTransition: (cb: () => void | Promise<void>) => {
				const kind = attrs.get("data-vt") ?? "unknown";
				void cb();
				const finished = new Promise<void>((resolve) => {
					finishQueue.push(resolve);
				});
				return {
					ready: Promise.resolve(),
					finished,
					skipTransition: () => {
						skipped.push(kind);
					},
				};
			},
		};
		const win = {
			innerWidth: 1280,
			innerHeight: 800,
			location: { pathname: "/guide/getting-started" },
			matchMedia: () => ({ matches: false }),
			addEventListener: (type: string, fn: (event: unknown) => void) => {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type)!.add(fn);
			},
			removeEventListener: (type: string, fn: (event: unknown) => void) => {
				listeners.get(type)?.delete(fn);
			},
		};
		const fire = (type: string, ev: unknown = {}) => {
			for (const fn of listeners.get(type) ?? []) fn(ev);
		};
		const makeAnchorHit = (label: string) => {
			const anchor = {
				click: () => {
					replayed.push(label);
					// Simulate re-entrant click bubbling through the window capture listener
					fire("click", {
						target: { closest: (sel: string) => (sel === "a" ? anchor : null) },
						button: 0,
						clientX: 100,
						clientY: 30,
					});
				},
			};
			return { closest: (sel: string) => (sel.includes("a[href]") ? anchor : null) };
		};

		const dispose = installRouteTransitions(router, { document: doc, window: win });

		// 1. Active route transition: click lands on <html> -> skips transition and clicks underlying link
		await router.onAfterPageLoad!("/api/");
		await router.onAfterRouteChange!("/api/");
		expect(attrs.get("data-vt")).toBe("route-fade");
		hitEl = makeAnchorHit("changelog");
		fire("pointerdown");
		fire("click", {
			target: { closest: () => null },
			button: 0,
			clientX: 1032,
			clientY: 32,
		});
		expect(skipped).toEqual(["route-fade"]);
		expect(attrs.has("data-vt")).toBe(false);
		expect(replayed).toEqual(["changelog"]);

		// 2. Modifier click, keyboard (0,0) click, and non-interactive hit are NOT replayed
		await router.onAfterPageLoad!("/changelog");
		await router.onAfterRouteChange!("/changelog");
		fire("click", {
			target: { closest: () => null },
			button: 0,
			ctrlKey: true,
			clientX: 200,
			clientY: 32,
		});
		fire("click", {
			target: { closest: () => null },
			button: 0,
			clientX: 0,
			clientY: 0,
		});
		expect(replayed).toEqual(["changelog"]);
		hitEl = { closest: () => null };
		fire("click", {
			target: { closest: () => null },
			button: 0,
			clientX: 200,
			clientY: 32,
		});
		expect(skipped).toEqual(["route-fade", "route-fade"]);
		expect(replayed).toEqual(["changelog"]);

		// 3. pointerdown occurred during transition, transition finished before mouseup/click
		await router.onAfterPageLoad!("/guide/getting-started");
		await router.onAfterRouteChange!("/guide/getting-started");
		fire("pointerdown");
		finishQueue.pop()!();
		await new Promise((r) => setTimeout(r, 0));
		expect(attrs.has("data-vt")).toBe(false);
		hitEl = makeAnchorHit("after-finish");
		fire("click", {
			target: { closest: () => null },
			button: 0,
			clientX: 150,
			clientY: 32,
		});
		expect(replayed).toEqual(["changelog", "after-finish"]);

		// 4. Active appearance transition is also skipped and click replayed immediately
		await runAppearanceTransition(
			() => {},
			{ clientX: 1120, clientY: 32 },
			{
				document: doc,
				window: win,
			},
		);
		expect(attrs.get("data-vt")).toBe("appearance");
		hitEl = makeAnchorHit("during-appearance");
		fire("pointerdown");
		fire("click", {
			target: { closest: () => null },
			button: 0,
			clientX: 1032,
			clientY: 32,
		});
		expect(skipped.at(-1)).toBe("appearance");
		expect(replayed.at(-1)).toBe("during-appearance");

		dispose();
	});

	it("isolates rapid transition interruptions (cancels active flip, ignores stale ready rejection & out-of-order route finish)", async () => {
		const attrs = new Map<string, string>();
		const skipped: number[] = [];
		const flipEvents: string[] = [];
		let pillTop = 100;
		let seq = 0;

		type DeferredTransition = {
			id: number;
			resolveReady: () => void;
			rejectReady: (err: unknown) => void;
			resolveFinished: () => void;
			updateResolved: boolean;
		};
		const transitions: DeferredTransition[] = [];
		const router: RouterLike = { route: { path: "/guide/a" } };

		const dispose = installRouteTransitions(router, {
			document: {
				documentElement: {
					setAttribute: (k, v) => attrs.set(k, v),
					removeAttribute: (k) => attrs.delete(k),
					style: { setProperty: () => {}, removeProperty: () => {} },
				},
				querySelector: (sel) => {
					if (sel === ".VPNavBar.has-sidebar") return {};
					if (sel === ".VPSidebar .VPSidebarItem.is-active > .item > .link") {
						const id = seq;
						return {
							getBoundingClientRect: () => ({ top: pillTop }),
							animate: () => ({
								pause: () => flipEvents.push(`pause:${id}`),
								play: () => flipEvents.push(`play:${id}`),
								cancel: () => flipEvents.push(`cancel:${id}`),
							}),
						};
					}
					return null;
				},
				querySelectorAll: () => [
					{ getAttribute: () => "/guide/a" },
					{ getAttribute: () => "/guide/b" },
					{ getAttribute: () => "/guide/c" },
				],
				startViewTransition: (cb) => {
					const id = ++seq;
					let resolveReady!: () => void;
					let rejectReady!: (err: unknown) => void;
					let resolveFinished!: () => void;
					const entry: DeferredTransition = {
						id,
						resolveReady,
						rejectReady,
						resolveFinished,
						updateResolved: false,
					};
					const ready = new Promise<void>((res, rej) => {
						entry.resolveReady = res;
						entry.rejectReady = rej;
					});
					const finished = new Promise<void>((res) => {
						entry.resolveFinished = res;
					});
					void Promise.resolve(cb()).then(() => {
						entry.updateResolved = true;
					});
					transitions.push(entry);
					return {
						ready,
						finished,
						skipTransition: () => {
							skipped.push(id);
						},
					};
				},
			},
			window: {
				innerWidth: 1280,
				innerHeight: 800,
				location: { pathname: "/guide/a" },
				matchMedia: () => ({ matches: false }),
			},
		});

		const flush = () => new Promise<void>((r) => setTimeout(r, 0));

		// Transition #1 plays its sidebar pill FLIP, then Transition #2 interrupts it mid-animation
		await router.onAfterPageLoad!("/guide/b");
		pillTop = 140;
		await router.onAfterRouteChange!("/guide/b");
		transitions[0]!.resolveReady();
		await flush();
		expect(flipEvents).toContain("play:1");

		// Start Transition #2 before Transition #1 finishes -> skips #1 and cancels active flip #1
		await router.onAfterPageLoad!("/guide/c");
		expect(skipped).toEqual([1]);
		expect(flipEvents).toContain("cancel:1");

		// Start Transition #3 before Transition #2 finishes loading -> onAfterPageLoad is NOT skipped for a different target
		await router.onAfterPageLoad!("/guide/a");
		expect(transitions).toHaveLength(3);
		expect(skipped).toEqual([1, 2]);

		// Stale out-of-order onAfterRouteChange for /guide/c must NOT close Transition #3's pendingFinish
		await router.onAfterRouteChange!("/guide/c");
		await flush();
		expect(transitions[2]!.updateResolved).toBe(false);

		// Stale AbortError / TimeoutError from Transition #2's ready promise must NOT cancel/resolve Transition #3
		const abortErr = new Error("aborted");
		abortErr.name = "AbortError";
		transitions[1]!.rejectReady(abortErr);
		await flush();
		expect(transitions[2]!.updateResolved).toBe(false);

		const timeoutErr = new Error("timeout");
		timeoutErr.name = "TimeoutError";
		transitions[0]!.rejectReady(timeoutErr);
		await flush();
		expect(transitions[2]!.updateResolved).toBe(false);

		// Completing Transition #3 resolves cleanly and plays its FLIP
		pillTop = 100;
		await router.onAfterRouteChange!("/guide/a");
		await flush();
		expect(transitions[2]!.updateResolved).toBe(true);
		transitions[2]!.resolveReady();
		await flush();
		expect(flipEvents).toContain("play:3");

		// dispose() skips any active transition cleanly
		dispose();
		expect(skipped).toEqual([1, 2, 3]);
		expect(flipEvents).toContain("cancel:3");
	});

	it("sets data-vt-nav-pill=glide only when switching between active desktop nav tabs and clears it on finish", async () => {
		const attrs = new Map<string, string>();
		let hasActiveNavPill = true;
		let sidebarHrefs = ["/guide/getting-started"];
		let finishTransition!: () => void;
		const router: RouterLike = { route: { path: "/guide/getting-started" } };
		const dispose = installRouteTransitions(router, {
			document: {
				documentElement: {
					setAttribute: (k, v) => attrs.set(k, v),
					removeAttribute: (k) => attrs.delete(k),
					style: { setProperty: () => {}, removeProperty: () => {} },
				},
				querySelector: (sel) => {
					if (sel === ".VPNavBar.has-sidebar") return {};
					if (sel === ".VPNavBar .VPNavBarMenu .VPNavBarMenuLink.active") {
						return hasActiveNavPill ? {} : null;
					}
					return null;
				},
				querySelectorAll: () => sidebarHrefs.map((href) => ({ getAttribute: () => href })),
				startViewTransition: (cb) => {
					const updateDone = Promise.resolve(cb());
					const finished = new Promise<void>((res) => {
						finishTransition = res;
					});
					return { ready: Promise.resolve(), finished: updateDone.then(() => finished) };
				},
			},
			window: {
				innerWidth: 1280,
				innerHeight: 800,
				location: { pathname: "/guide/getting-started" },
				matchMedia: () => ({ matches: false }),
			},
		});

		const flush = () => new Promise<void>((r) => setTimeout(r, 0));

		// Guide -> API (both have active nav pill, sidebar swaps): sets data-vt-nav-pill=glide before finish, clears after
		await router.onAfterPageLoad!("/api/");
		expect(attrs.has("data-vt-nav-pill")).toBe(false);
		sidebarHrefs = ["/api/Flux"];
		await router.onAfterRouteChange!("/api/");
		expect(attrs.get("data-vt-nav-pill")).toBe("glide");
		finishTransition();
		await flush();
		expect(attrs.has("data-vt-nav-pill")).toBe(false);

		// API -> Home (no active nav pill on Home): omits data-vt-nav-pill so :only-child fades cleanly
		await router.onAfterPageLoad!("/");
		hasActiveNavPill = false;
		sidebarHrefs = [];
		await router.onAfterRouteChange!("/");
		expect(attrs.has("data-vt-nav-pill")).toBe(false);
		finishTransition();
		await flush();

		dispose();
	});

	it("morphs left/right insets alongside translateY when sidebar pill FLIP crosses nesting levels", async () => {
		const attrs = new Map<string, string>();
		const frames: Record<string, string[]>[] = [];
		let pillRect = { top: 120, left: 20, right: 252 };
		let resolveReady!: () => void;
		let finishTransition!: () => void;
		const router: RouterLike = { route: { path: "/guide/a" } };
		const dispose = installRouteTransitions(router, {
			document: {
				documentElement: {
					setAttribute: (k, v) => attrs.set(k, v),
					removeAttribute: (k) => attrs.delete(k),
					style: { setProperty: () => {}, removeProperty: () => {} },
				},
				querySelector: (sel) => {
					if (sel === ".VPNavBar.has-sidebar") return {};
					if (sel === ".VPSidebar .VPSidebarItem.is-active > .item > .link") {
						return {
							getBoundingClientRect: () => pillRect,
							animate: (kf: Record<string, string[]>) => {
								frames.push(kf);
								return { pause: () => {}, play: () => {}, cancel: () => {} };
							},
						};
					}
					return null;
				},
				querySelectorAll: () => [
					{ getAttribute: () => "/guide/a" },
					{ getAttribute: () => "/guide/b" },
				],
				startViewTransition: (cb) => {
					const updateDone = Promise.resolve(cb());
					const ready = new Promise<void>((res) => {
						resolveReady = res;
					});
					const finished = new Promise<void>((res) => {
						finishTransition = res;
					});
					return { ready, finished: updateDone.then(() => finished) };
				},
			},
			window: {
				innerWidth: 1280,
				innerHeight: 800,
				location: { pathname: "/guide/a" },
				matchMedia: () => ({ matches: false }),
			},
		});

		// Top-level (left:20, right:252) -> nested (left:38, right:252): expands left inset without shifting right edge
		await router.onAfterPageLoad!("/guide/b");
		pillRect = { top: 184, left: 38, right: 252 };
		await router.onAfterRouteChange!("/guide/b");
		resolveReady();
		finishTransition();
		await new Promise<void>((r) => setTimeout(r, 0));

		// Nested (left:38, right:252) -> top-level split-button (left:20, right:218): morphs both left & right insets
		await router.onAfterPageLoad!("/guide/a");
		pillRect = { top: 120, left: 20, right: 218 };
		await router.onAfterRouteChange!("/guide/a");
		resolveReady();
		finishTransition();
		await new Promise<void>((r) => setTimeout(r, 0));

		expect(frames).toEqual([
			{ transform: ["translateY(-64px)", "none"], left: ["-18px", "0px"] },
			{
				transform: ["translateY(64px)", "none"],
				left: ["18px", "0px"],
				right: ["-34px", "0px"],
			},
		]);
		dispose();
	});

	it("keeps ::view-transition non-blocking, avoids live border-radius:0 nav-pill flashes, and uses centered ::before outline rails", () => {
		const transitionsCss = readFileSync(
			resolve(import.meta.dirname, "../../templates/runtime/transitions.css"),
			"utf8",
		);
		const localNavCss = readFileSync(
			resolve(import.meta.dirname, "../../templates/runtime/local-nav.css"),
			"utf8",
		);
		expect(transitionsCss).toMatch(/::view-transition\s*\{[^}]*pointer-events:\s*none;/);
		expect(transitionsCss).toMatch(
			/html\[data-vt\^="route-"\]\[data-vt-sidebar="same"\]\s*\{\s*view-transition-name:\s*none;/,
		);
		expect(transitionsCss).toMatch(
			/html\[data-vt\^="route-"\]\[data-vt-sidebar="same"\]::view-transition\s*\{\s*background-color:\s*transparent;\s*clip-path:\s*inset\(/,
		);
		// Live nav pill never flattens to a sharp rectangle during transitions
		expect(transitionsCss).not.toMatch(/m3-nav-pill;\s*border-radius:\s*0/);
		expect(transitionsCss).toMatch(
			/html\[data-vt-nav-pill="glide"\]::view-transition-group\(m3-nav-pill\)\s*\{[^}]*background-color:\s*var\(--m3-secondary-container\);/,
		);
		// Open collapsible sidebar items unclip during same-sidebar pill FLIP
		expect(transitionsCss).toMatch(/html\[data-vt-sidebar="same"\][^}]*overflow:\s*visible;/);
		// Aside outline uses border-left: 0 + centered ::before track instead of border-left
		expect(localNavCss).toMatch(
			/\.VPDocAsideOutline\.VPDocAsideOutline\s+\.content\s*\{[^}]*border-left:\s*0;/,
		);
		expect(localNavCss).toMatch(
			/\.VPDocAsideOutline\.VPDocAsideOutline\s+\.outline-marker\s*\{[^}]*left:\s*0;[^}]*width:\s*3px;/,
		);
	});
});
