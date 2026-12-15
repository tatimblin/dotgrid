import { loadTick, resumeTick, playTick } from "./tick-sound";

const TICKS_PER_YEAR = 6; // bi-monthly cadence: one tick every two months
const STEP_YEARS = 1 / TICKS_PER_YEAR; // axis step, in years, between adjacent ticks
const TICK_GAP_PX = 13; // vertical px between adjacent cadence ticks (strip spacing)
const MAGNIFY_SPREAD = 90; // px around the fixed center over which ticks gently grow
const MAGNIFY_GAIN = 0.35; // gentle: max fractional length boost near the center
const FADE_SPREAD = 220; // px over which distant ticks fade toward FADE_MIN
const FADE_MIN = 0.12; // opacity floor for the farthest ticks
const TICK = {
	// tick length (px) at rest (base) and at the center (max), per kind
	cadence: { base: 12, max: 20 },
	year: { base: 22, max: 32 }, // January (year-boundary) ticks are longer
} as const;
const SWAP_MS = 260; // crossfade dip duration when the clip changes
const SETTLE_MS = 420; // strip scroll animation duration for autoplay/keyboard steps
const TICK_MIN_GAP_MS = 55; // min gap between tick sounds so a fast scrub can't machine-gun them

/** Month name → 0-based index, covering full names and the abbreviations the
 *  clip metadata uses (including the non-standard "Sept"). */
const MONTHS: Record<string, number> = {
	jan: 0, january: 0,
	feb: 1, february: 1,
	mar: 2, march: 2,
	apr: 3, april: 3,
	may: 4,
	jun: 5, june: 5,
	jul: 6, july: 6,
	aug: 7, august: 7,
	sep: 8, sept: 8, september: 8,
	oct: 9, october: 9,
	nov: 10, november: 10,
	dec: 11, december: 11,
};

/**
 * Parse a clip date like "June 2025" / "Sept 2024" into a continuous time
 * (year + month/12). Returns NaN when the string doesn't match, so callers can
 * fall back to synthetic evenly-spaced times.
 */
function parseClipTime(date: string): number {
	const m = date.trim().toLowerCase().match(/^([a-z]+)\.?\s+(\d{4})$/);
	if (!m) return NaN;
	const month = MONTHS[m[1]];
	const year = Number(m[2]);
	if (month === undefined || !Number.isFinite(year)) return NaN;
	return year + month / 12;
}

/** Smoothstep easing on t in [0,1]. */
function smoothstep(t: number): number {
	const c = Math.max(0, Math.min(1, t));
	return c * c * (3 - 2 * c);
}

export interface Clip {
	src: string; // H.264 mp4 (universal fallback)
	srcWebm: string; // optional AV1/VP9 webm, preferred where playable ("" = none)
	desc: string;
	loc: string;
	date: string;
	alt: string;
}

/** Detail of the bubbling `video-carousel:change` event. */
export interface VideoCarouselChangeDetail {
	index: number;
	clip: Readonly<Clip>;
	userDriven: boolean; // a drag, tap or key; false for autoplay and the initial select
	changed: boolean; // false when the clip re-selected itself
}

/**
 * `<video-carousel>` — autoplays through a list of clips rendered as a single
 * `<dotted-grid>` halftone, advancing when each clip ends. A vertical date ruler
 * on the side works like maximeheckel.com's reading-progress ruler: a selection
 * marker is FIXED at the ruler's vertical center while a strip of uniformly
 * spaced cadence ticks SCROLLS behind it. The selected clip's date scrolls to
 * the center marker; the ruler doubles as a scrubber (drag / click / keyboard).
 *
 * Ticks sit on a continuous time axis at a fixed cadence (TICKS_PER_YEAR), so
 * clips generally land mid-tick or on alternating ticks — intended. Ticks that
 * fall on a January (a whole year) are longer and carry the year in small text.
 * `axis="even"` swaps that for one tick per clip at the same pitch, with no years.
 *
 * The clip list is authored in the light DOM by the Astro wrapper: the ruler
 * (`[data-vc-ruler]`) holds one `<button class="vc__tick vc__tick--major">` per
 * clip carrying `data-index / data-src / data-desc / data-loc / data-date`, so
 * the content is present (and the dates readable) even before/without JS. On
 * connect this element reads those buttons for the clip data + time axis, then
 * replaces them with the generated scrolling strip, and drives the
 * `<dotted-grid data-vc-grid>` + caption from the selection.
 *
 * Lifecycle mirrors the sibling packages (dotted-grid): a
 * `listeners` cleanup array, a `rafId` guard, a `ResizeObserver`, reduced-motion
 * handling, and thorough teardown (Layout uses ClientRouter view transitions).
 */
export class VideoCarouselElement extends HTMLElement {
	private grid: Element | null = null;
	private ruler: HTMLElement | null = null;
	private descEl: HTMLElement | null = null;
	private locEl: HTMLElement | null = null;
	private dateEl: HTMLElement | null = null;
	private caption: HTMLElement | null = null;
	private stage: HTMLElement | null = null;
	private strip: HTMLElement | null = null;
	private marker: HTMLElement | null = null;

	/** Last published metrics, so a re-measure that changes nothing writes nothing
	    (a custom-property write from inside a ResizeObserver callback that in turn
	    resizes anything triggers "ResizeObserver loop completed with undelivered
	    notifications"). */
	private lastRulerExtent = -1;
	private lastBottomExtent = -1;
	private lastCaptionH = -1;

	private clips: Clip[] = [];
	private clipTimes: number[] = []; // continuous time per clip, in years
	private tickEls: HTMLElement[] = []; // cadence ticks, DOM order
	private tickTimes: number[] = []; // continuous time per cadence tick
	private axisStart = 0; // time (years) of the first cadence tick
	private current = 0;
	private stripOffset = 0; // current strip translateY (px)

	private resizeObserver: ResizeObserver | null = null;
	private reducedMotion: MediaQueryList | null = null;
	private listeners: Array<() => void> = [];
	private rafId: number | null = null;
	private swapTimer: number | null = null;
	private settleTimer: number | null = null;

	private pressing = false; // a pointer is down on the ruler
	private pressPointer = -1; // that pointer's id
	private scrubbing = false; // the press has passed TAP_SLOP and owns the strip
	private dragStart = 0; // pointer coord (main axis) at press, then at scrub start (client px)
	private dragCrossStart = 0; // pointer coord (cross axis) at press (client px)
	private dragStartOffset = 0; // strip offset at scrub start (px)
	private endedDuringPress = false; // the clip ended under a press; advance when it lets go

	private tickSrc = ""; // tick-sound asset URL (from the `tick-src` attr); "" = off
	private muted = false; // reflects the persisted `sound` preference
	private lastTickAt = 0; // timestamp of the last emitted tick (ms), for throttling

	// Prefetch of the next clip so the grid's incoming buffer reads from cache.
	private prefetchLink: HTMLLinkElement | null = null; // reused <link rel=prefetch>
	private prefersWebm: boolean | null = null; // cached canPlayType('video/webm')

	// Orientation: vertical (desktop, ruler beside the video) or horizontal
	// (mobile, ruler as a strip below the card). The single source of truth for
	// all axis-dependent geometry — recomputed on connect and on the media query.
	private orientation: "vertical" | "horizontal" = "vertical";
	private orientationMQ: MediaQueryList | null = null;

	/** True when the ruler runs along the X axis (mobile). */
	private get horizontal(): boolean {
		return this.orientation === "horizontal";
	}

	/** The ruler's length along its main axis (width when horizontal, else height). */
	private mainSize(): number {
		const r = this.ruler;
		if (!r) return 0;
		return this.horizontal ? r.clientWidth : r.clientHeight;
	}

	connectedCallback() {
		this.grid = this.querySelector("[data-vc-grid]");
		this.ruler = this.querySelector<HTMLElement>("[data-vc-ruler]");
		this.stage = this.querySelector<HTMLElement>("[data-vc-stage]");
		this.descEl = this.querySelector<HTMLElement>("[data-vc-desc]");
		this.locEl = this.querySelector<HTMLElement>("[data-vc-loc]");
		this.dateEl = this.querySelector<HTMLElement>("[data-vc-date]");
		this.caption = this.querySelector<HTMLElement>(".vc__caption");
		if (!this.grid || !this.ruler) return;

		const majorTicks = Array.from(
			this.ruler.querySelectorAll<HTMLElement>(".vc__tick--major")
		);
		this.clips = majorTicks.map((t) => ({
			src: t.dataset.src ?? "",
			srcWebm: t.dataset.srcWebm ?? "",
			desc: t.dataset.desc ?? "",
			loc: t.dataset.loc ?? "",
			date: t.dataset.date ?? "",
			alt: t.dataset.alt ?? "",
		}));
		if (!this.clips.length) return;

		// Ruler side: `ruler-side="right"` places the ruler to the RIGHT of the card
		// (default "left"). A pure CSS concern in the vertical orientation (tick math
		// is symmetric about the strip), so we just toggle the modifier class on the
		// host; styles.css mirrors the anchoring. Unaffected by the mobile flip.
		this.classList.toggle(
			"vc--ruler-right",
			this.getAttribute("ruler-side") === "right"
		);

		// Orientation drives all axis-dependent geometry; set it before building.
		// `orientation="vertical|horizontal"` PINS the axis (e.g. the full-bleed hero
		// wants a vertical ruler even on a narrow screen), bypassing the media-query
		// flip. Absent → responsive: vertical on desktop, horizontal ≤640px.
		const locked = this.getAttribute("orientation");
		if (locked === "vertical" || locked === "horizontal") {
			this.orientation = locked;
		} else {
			this.orientationMQ = window.matchMedia("(max-width: 640px)");
			this.orientation = this.orientationMQ.matches ? "horizontal" : "vertical";
		}

		this.buildRuler();

		this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
		const onMotionChange = () => this.refresh();
		this.reducedMotion.addEventListener("change", onMotionChange);
		this.listeners.push(() =>
			this.reducedMotion?.removeEventListener("change", onMotionChange)
		);

		// Flip vertical↔horizontal at the mobile breakpoint. buildRuler() rewrites
		// tick positions (left vs top) + the modifier class; the pointer/keyboard
		// listeners bind to the ruler itself (they survive replaceChildren), so we
		// do NOT re-attach them. scrollToClip re-seats the offset for the new axis.
		// Skipped when orientation is pinned (orientationMQ stays null).
		if (this.orientationMQ) {
			const onOrientationChange = () => {
				const next = this.orientationMQ?.matches ? "horizontal" : "vertical";
				if (next === this.orientation) return;
				this.orientation = next;
				this.buildRuler();
				this.scrollToClip(this.current, false);
			};
			this.orientationMQ.addEventListener("change", onOrientationChange);
			this.listeners.push(() =>
				this.orientationMQ?.removeEventListener("change", onOrientationChange)
			);
		}

		// Tick sound: load the asset (if authored) on the first approach to the
		// ruler — a hover, press, focus or key — not on connect, so a page that
		// never touches the ruler never builds an AudioContext or fetches the
		// sound. Hover and focus come before the press that ticks, so the buffer
		// is usually decoded in time for the first one. Also track the global
		// mute preference. Mirrors the theme toggle wiring — the footer flips
		// `localStorage.sound` and dispatches `soundchange`; we refresh from it.
		this.tickSrc = this.getAttribute("tick-src") ?? "";
		if (this.tickSrc) {
			const ruler = this.ruler;
			const arm = ["pointerenter", "pointerdown", "focusin", "keydown"];
			const onFirst = () => {
				disarm();
				loadTick(this.tickSrc);
			};
			const disarm = () => arm.forEach((t) => ruler.removeEventListener(t, onFirst));
			arm.forEach((t) => ruler.addEventListener(t, onFirst));
			this.listeners.push(disarm);
		}
		this.muted = this.readMuted();
		const onSoundChange = () => {
			this.muted = this.readMuted();
		};
		document.addEventListener("soundchange", onSoundChange);
		this.listeners.push(() =>
			document.removeEventListener("soundchange", onSoundChange)
		);

		// Advance when the current clip finishes (dotted-grid re-broadcasts the
		// video's `ended` as this bubbling event, thanks to the `no-loop` attr).
		//
		// The grid announces a clip's end once per buffer, so one that lands during
		// a press has to be remembered or autoplay parks on the last frame for good.
		const onEnded = () => {
			if (this.pressing) this.endedDuringPress = true;
			else this.select(this.current + 1);
		};
		this.addEventListener("dotted-grid:ended", onEnded as EventListener);
		this.listeners.push(() =>
			this.removeEventListener("dotted-grid:ended", onEnded as EventListener)
		);

		this.attachRulerInteraction();

		// Center depends on the ruler's height, so re-center + re-magnify on resize.
		// refresh() (via scrollToClip) also republishes the bottom-UI extent on its
		// coalesced frame — the caption is observed too, since its wrap count changes
		// the reserve a consumer must leave above it.
		this.resizeObserver = new ResizeObserver(() =>
			this.scrollToClip(this.current, false)
		);
		this.resizeObserver.observe(this.ruler);
		if (this.caption) this.resizeObserver.observe(this.caption);

		this.select(0, { initial: true });
	}

	disconnectedCallback() {
		if (this.rafId !== null) cancelAnimationFrame(this.rafId);
		this.rafId = null;
		if (this.swapTimer !== null) clearTimeout(this.swapTimer);
		this.swapTimer = null;
		if (this.settleTimer !== null) clearTimeout(this.settleTimer);
		this.settleTimer = null;
		this.pressing = false;
		this.scrubbing = false;
		this.endedDuringPress = false;
		this.resizeObserver?.disconnect();
		this.resizeObserver = null;
		this.listeners.forEach((off) => off());
		this.listeners = [];
		this.tickEls = [];
		this.tickTimes = [];
		this.strip = null;
		this.marker = null;
		this.orientationMQ = null;
		this.caption = null;
		this.lastRulerExtent = -1;
		this.lastBottomExtent = -1;
		this.lastCaptionH = -1;
		// A re-connected element rebuilds its ruler from the authored ticks, so let
		// the strip fade in again rather than inheriting a stale "ready".
		delete this.dataset.ready;
	}

	// --- ruler construction ------------------------------------------------

	/**
	 * Fan out runs of clips that parsed to the SAME continuous time so each gets a
	 * distinct, monotonically increasing position. Without this, month-precise dates
	 * make consecutive same-month clips share one strip offset: `nearestClip` can
	 * only ever return the run's first member (so the inner clips are unreachable by
	 * drag/tap) and the selection sits frozen across the run before jumping. Members
	 * after the first are pushed forward across at most one cadence step's worth of
	 * room (never past the next distinct time), keeping the ruler chronological.
	 */
	private spreadSameTimeClips() {
		const n = this.clipTimes.length;
		let i = 0;
		while (i < n) {
			let j = i + 1;
			while (j < n && this.clipTimes[j] === this.clipTimes[i]) j++;
			const runLen = j - i;
			if (runLen > 1) {
				const base = this.clipTimes[i];
				// Room to fan into: up to the next distinct time, but no more than one
				// cadence step so the run stays visually clustered on the ruler.
				const next = j < n ? this.clipTimes[j] : base + STEP_YEARS;
				const room = Math.min(STEP_YEARS, next - base);
				const gap = room / runLen; // leave a slot before `next`, keep order strict
				for (let k = 1; k < runLen; k++) {
					this.clipTimes[i + k] = base + gap * k;
				}
			}
			i = j;
		}
	}

	/**
	 * Build the continuous time axis from the clip dates, generate the uniformly
	 * spaced cadence tick strip (year-boundary ticks enlarged and labelled), and
	 * add the fixed center marker + fixed date label. The scrolling strip and the
	 * fixed elements are siblings inside the ruler so the marker/label stay put.
	 */
	private buildRuler() {
		const ruler = this.ruler;
		if (!ruler) return;

		ruler.setAttribute("role", "slider");
		ruler.setAttribute("tabindex", "0");
		ruler.setAttribute("aria-valuemin", "0");
		ruler.setAttribute("aria-valuemax", String(this.clips.length - 1));
		ruler.classList.toggle("vc__ruler--horizontal", this.horizontal);

		// `axis="even"`: one tick per clip at an even pitch, ignoring the dates, for
		// lists too bunched in time to scrub. Each clip takes the next cadence step,
		// so every position calculation below works unchanged.
		const even = this.getAttribute("axis") === "even";
		let tickCount: number;
		if (even) {
			this.clipTimes = this.clips.map((_, i) => i * STEP_YEARS);
			this.axisStart = 0;
			tickCount = this.clips.length;
		} else {
			// Clip times: parse dates; if any fails, fall back to synthetic spacing so
			// the ruler still renders sensibly.
			this.clipTimes = this.clips.map((c) => parseClipTime(c.date));
			if (this.clipTimes.some((t) => !Number.isFinite(t))) {
				this.clipTimes = this.clips.map((_, i) => i * STEP_YEARS);
			}

			// Dates are only month-precise, so runs of clips sharing a month (e.g. four
			// "April 2025" clips) collapse onto ONE strip offset — dragging can't land on
			// the inner ones and the selection sits dead across a run, then jumps. Nudge
			// each same-time run into distinct, still-chronological sub-positions: keep
			// the first member on its true time and fan the rest forward across a slice of
			// the room before the next distinct date (capped so they stay within a tick).
			this.spreadSameTimeClips();

			// Snap the axis to whole cadence steps and pad one step on each end so the
			// first/last clip is never flush against a strip edge.
			const tMin = Math.min(...this.clipTimes);
			const tMax = Math.max(...this.clipTimes);
			this.axisStart = Math.floor(tMin / STEP_YEARS) * STEP_YEARS - STEP_YEARS;
			const axisEnd = Math.ceil(tMax / STEP_YEARS) * STEP_YEARS + STEP_YEARS;
			tickCount = Math.round((axisEnd - this.axisStart) / STEP_YEARS) + 1;
		}

		this.strip = document.createElement("div");
		this.strip.className = "vc__strip";

		this.tickEls = [];
		this.tickTimes = [];
		for (let k = 0; k < tickCount; k++) {
			const time = this.axisStart + k * STEP_YEARS;
			// An even axis has no calendar, so a year label would misplace.
			const isYear = !even && Math.abs(time - Math.round(time)) < 1e-6;
			const tick = document.createElement("span");
			tick.className = isYear ? "vc__tick vc__tick--year" : "vc__tick";
			tick.setAttribute("aria-hidden", "true");
			// Position along the strip's main axis; clear the opposite property so a
			// rebuild after an orientation flip never leaves a stale top/left.
			const pos = `${(k * TICK_GAP_PX).toFixed(1)}px`;
			if (this.horizontal) {
				tick.style.left = pos;
				tick.style.top = "";
			} else {
				tick.style.top = pos;
				tick.style.left = "";
			}
			if (isYear) {
				const label = document.createElement("span");
				label.className = "vc__tick-year";
				label.textContent = String(Math.round(time));
				tick.appendChild(label);
			}
			this.strip.appendChild(tick);
			this.tickEls.push(tick);
			this.tickTimes.push(time);
		}

		this.marker = document.createElement("span");
		this.marker.className = "vc__marker";
		this.marker.setAttribute("aria-hidden", "true");

		ruler.replaceChildren(this.strip, this.marker);

		// The authored no-JS ticks (.vc__tick--major, one per clip) have just been
		// thrown away and replaced by the generated cadence strip, which looks nothing
		// like them — a visible substitution on hydration. Mark the host so CSS can
		// fade the finished strip in over that swap, and announce it for consumers.
		// Opacity only, deliberately: the ruler's BOX must keep its height, because
		// publishMetrics() measures it to publish --vc-bottom-ui-extent (which the
		// hero relays into --hero-floor and the whole fold arithmetic), and the
		// layout spec fails outright on a zero-height ruler or caption.
		this.dataset.ready = "true";
		this.dispatchEvent(new CustomEvent("video-carousel:ready", { bubbles: true }));
	}

	private attachRulerInteraction() {
		const ruler = this.ruler;
		if (!ruler) return;

		// Pointer down/move/up owns BOTH tap and drag (no separate click handler, so
		// a drag's synthetic click can't fight the release snap). A drag scrolls the
		// strip and settles on the clip under the center marker; a tap (no movement
		// past TAP_SLOP) selects the clip nearest the tapped position. A
		// `pointercancel` means the browser took the gesture (a page scroll starting
		// on a horizontal ruler), so it selects nothing.
		const TAP_SLOP = 4; // px of movement below which a gesture counts as a tap
		// Pointer coord along the ruler's main axis (X when horizontal, else Y), and
		// across it.
		const coordOf = (e: PointerEvent) => (this.horizontal ? e.clientX : e.clientY);
		const crossOf = (e: PointerEvent) => (this.horizontal ? e.clientY : e.clientX);
		const announce = (name: string, detail?: { cancelled: boolean }) =>
			this.dispatchEvent(
				new CustomEvent(`video-carousel:${name}`, { bubbles: true, detail })
			);
		// Clear the press; true if it had become a scrub.
		const release = () => {
			const scrubbed = this.scrubbing;
			this.pressing = false;
			this.scrubbing = false;
			ruler.classList.remove("is-dragging");
			try {
				ruler.releasePointerCapture(this.pressPointer);
			} catch {
				/* pointer may already be released */
			}
			return scrubbed;
		};
		const abortPress = () => {
			const scrubbed = release();
			if (this.endedDuringPress) this.select(this.current + 1);
			else if (scrubbed) this.scrollToClip(this.current, true);
			if (scrubbed) announce("scrubend", { cancelled: true });
		};
		const onPointerDown = (e: PointerEvent) => {
			if (!e.isPrimary) return; // a second finger neither restarts nor ends a press
			if (this.pressing) abortPress(); // a pointerup went missing (a context menu)
			this.pressing = true;
			this.pressPointer = e.pointerId;
			this.endedDuringPress = false;
			this.dragStart = coordOf(e);
			this.dragCrossStart = crossOf(e);
			ruler.setPointerCapture(e.pointerId);
		};
		const onPointerMove = (e: PointerEvent) => {
			if (!this.pressing || e.pointerId !== this.pressPointer) return;
			const coord = coordOf(e);
			if (!this.scrubbing) {
				const along = Math.abs(coord - this.dragStart);
				const across = Math.abs(crossOf(e) - this.dragCrossStart);
				// `pan-y` shares a horizontal ruler with the page, so a mostly vertical
				// move is the start of a scroll even if it has wandered past the slop.
				if (along <= TAP_SLOP || (this.horizontal && across > along)) return;
				this.scrubbing = true;
				// Measure from here so the strip doesn't jump by the slop.
				this.dragStart = coord;
				this.dragStartOffset = this.stripOffset;
				ruler.classList.add("is-dragging");
				announce("scrubstart");
			}
			const size = this.mainSize();
			const raw = this.dragStartOffset + (coord - this.dragStart);
			this.stripOffset = this.clampOffset(raw, size);
			this.refresh();
			// Live scrub: select the clip under the center marker as it passes, so a
			// drag flashes each video by. scrollToClip() is a no-op on the offset
			// while dragging (below), so this never yanks the strip off the finger.
			const idx = this.scrubClip(this.timeAtY(size / 2, size));
			if (idx !== this.current) this.select(idx, { userDriven: true });
		};
		const onPointerUp = (e: PointerEvent) => {
			if (!this.pressing || e.pointerId !== this.pressPointer) return;
			const scrubbed = release();
			const rect = ruler.getBoundingClientRect();
			const size = this.horizontal ? rect.width : rect.height;
			// Drag: snap to the clip at the center marker. Tap: snap to the clip
			// nearest the tapped position along the main axis.
			const at = scrubbed
				? size / 2
				: this.horizontal
					? e.clientX - rect.left
					: e.clientY - rect.top;
			const target = this.nearestClip(this.timeAtY(at, size));
			// The clip that ended is still the one showing: move on rather than
			// replaying it, which would never announce an end again. Landing on another
			// clip has already started that one, so the old end no longer counts.
			if (this.endedDuringPress && target === this.current) {
				this.select(this.current + 1);
			} else {
				this.select(target, { userDriven: true });
			}
			if (scrubbed) announce("scrubend", { cancelled: false });
		};
		const onPointerCancel = (e: PointerEvent) => {
			if (this.pressing && e.pointerId === this.pressPointer) abortPress();
		};
		ruler.addEventListener("pointerdown", onPointerDown);
		ruler.addEventListener("pointermove", onPointerMove);
		ruler.addEventListener("pointerup", onPointerUp);
		ruler.addEventListener("pointercancel", onPointerCancel);
		this.listeners.push(() => {
			ruler.removeEventListener("pointerdown", onPointerDown);
			ruler.removeEventListener("pointermove", onPointerMove);
			ruler.removeEventListener("pointerup", onPointerUp);
			ruler.removeEventListener("pointercancel", onPointerCancel);
		});

		// Keyboard: arrows step through clips; Home/End jump to first/last (no wrap,
		// matching slider semantics).
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
				e.preventDefault();
				this.select(Math.max(0, this.current - 1), { userDriven: true });
			} else if (e.key === "ArrowDown" || e.key === "ArrowRight") {
				e.preventDefault();
				this.select(Math.min(this.clips.length - 1, this.current + 1), {
					userDriven: true,
				});
			} else if (e.key === "Home") {
				e.preventDefault();
				this.select(0, { userDriven: true });
			} else if (e.key === "End") {
				e.preventDefault();
				this.select(this.clips.length - 1, { userDriven: true });
			}
		};
		ruler.addEventListener("keydown", onKeyDown);
		this.listeners.push(() => ruler.removeEventListener("keydown", onKeyDown));
	}

	// --- axis helpers ------------------------------------------------------

	/** Strip Y (px from strip top) for a continuous time. */
	private tickY(time: number): number {
		return ((time - this.axisStart) / STEP_YEARS) * TICK_GAP_PX;
	}

	/** Strip offset (translateY) that places `time` at the ruler's vertical center. */
	private offsetFor(time: number, rulerHeight: number): number {
		return rulerHeight / 2 - this.tickY(time);
	}

	/** Continuous time currently sitting at a given ruler-relative Y. */
	private timeAtY(y: number, rulerHeight: number): number {
		// stripY = y - stripOffset; time = axisStart + stripY/TICK_GAP_PX * STEP_YEARS
		void rulerHeight;
		const stripY = y - this.stripOffset;
		return this.axisStart + (stripY / TICK_GAP_PX) * STEP_YEARS;
	}

	/** Clamp the strip offset so clips never scroll past the marker. */
	private clampOffset(offset: number, rulerHeight: number): number {
		const min = this.offsetFor(Math.max(...this.clipTimes), rulerHeight);
		const max = this.offsetFor(Math.min(...this.clipTimes), rulerHeight);
		return Math.max(min, Math.min(max, offset));
	}

	/**
	 * Live-scrub selection with hysteresis. Unlike `nearestClip` (which flips at
	 * the midpoint between two clips — so pointer jitter near that midpoint chatters
	 * A↔B↔A and machine-guns the tick sound), this only leaves the current clip once
	 * the marker actually crosses a NEIGHBOUR's position. Between two clips it holds
	 * the current one, giving each a full "dead zone" up to the next clip's time.
	 */
	private scrubClip(time: number): number {
		let i = this.current;
		// Walk toward the marker one clip at a time; stop as soon as the marker
		// hasn't yet reached the next neighbour in that direction.
		while (i + 1 < this.clipTimes.length && time >= this.clipTimes[i + 1]) i++;
		while (i - 1 >= 0 && time <= this.clipTimes[i - 1]) i--;
		return i;
	}

	/** Index of the clip whose time is nearest a given continuous time. */
	private nearestClip(time: number): number {
		let nearest = 0;
		let best = Infinity;
		this.clipTimes.forEach((t, i) => {
			const d = Math.abs(t - time);
			if (d < best) {
				best = d;
				nearest = i;
			}
		});
		return nearest;
	}

	/** Read the persisted mute preference. Absent / "on" = unmuted; "off" = muted. */
	private readMuted(): boolean {
		try {
			return localStorage.getItem("sound") === "off";
		} catch {
			return false; // storage unavailable (private mode etc.) — default to on
		}
	}

	// --- selection ---------------------------------------------------------

	/**
	 * Select clip `i` (wrapping): swap the video src, update caption + ruler.
	 * `initial` skips the src replay + defers the first layout measure; `userDriven`
	 * marks a direct interaction (click/drag/keyboard) so it can emit a tick sound —
	 * autoplay advance leaves both false and stays silent.
	 */
	private select(
		i: number,
		{ initial = false, userDriven = false }: { initial?: boolean; userDriven?: boolean } = {}
	) {
		if (!this.clips.length) return;
		const n = this.clips.length;
		const index = ((i % n) + n) % n; // wrap-around
		const changed = index !== this.current;
		const clip = this.clips[index];
		this.current = index;
		this.endedDuringPress = false; // this select restarts or replaces what ended

		// Tick on user-driven changes only (not autoplay, not a no-op re-select).
		// Throttle to TICK_MIN_GAP_MS: a fast drag-scrub crosses many clips within a
		// few ms, and one overlapping tick per clip stacks into a glitchy buzz.
		if (userDriven && changed && !this.muted && this.tickSrc) {
			const now = performance.now();
			if (now - this.lastTickAt >= TICK_MIN_GAP_MS) {
				this.lastTickAt = now;
				resumeTick(); // the interaction is a gesture — unlocks the context first time
				playTick(this.tickSrc);
			}
		}

		if (this.grid) {
			if (this.grid.getAttribute("src") !== clip.src) {
				// CUT, don't blend, when the visitor PICKED this clip. A transition is a
				// passive handoff: right when autoplay moves on by itself, wrong for a
				// deliberate selection, where blending from the clip they just left means
				// their pick opens on the previous video and then transitions away from
				// it. Tapping a date should land on that date.
				if (userDriven) {
					(this.grid as { cutNext?: () => void }).cutNext?.();
				}
				this.crossfade();
				// Set src-webm first so it's present when the grid reacts to `src`;
				// setAttribute fires attributeChangedCallback per attr, and the src
				// change is what triggers the (single) source swap.
				if (clip.srcWebm) this.grid.setAttribute("src-webm", clip.srcWebm);
				else this.grid.removeAttribute("src-webm");
				this.grid.setAttribute("src", clip.src);
			} else if (!initial) {
				// Same file as the outgoing clip (e.g. adjacent clips reuse a src, or
				// wrapping last→first): the src attr is unchanged so it won't reload,
				// and with `no-loop` the video is parked on its final frame. Restart it.
				(this.grid as { replay?: () => void }).replay?.();
			}
			// Warm the following clip regardless of whether THIS one reloaded (covers
			// the initial select, where clip[0] is already the grid's src).
			this.prefetchNext(index);
		}

		if (this.descEl) this.descEl.textContent = clip.desc;
		if (this.locEl) this.locEl.textContent = clip.loc;
		if (this.dateEl) this.dateEl.textContent = clip.date;

		this.ruler?.setAttribute("aria-valuenow", String(index));
		this.ruler?.setAttribute(
			"aria-valuetext",
			`${clip.desc} — ${clip.loc} — ${clip.date}`
		);

		// Let layout settle on the first paint before measuring the ruler height.
		if (initial) requestAnimationFrame(() => this.scrollToClip(index, false));
		else this.scrollToClip(index, true);

		const detail: VideoCarouselChangeDetail = { index, clip, userDriven, changed };
		this.dispatchEvent(
			new CustomEvent("video-carousel:change", { bubbles: true, detail })
		);
	}

	/**
	 * Warm the browser cache with the clip that follows `index` so the grid's
	 * double-buffer decode reads from cache instead of the network at swap time.
	 * Uses a single reused `<link rel="prefetch" as="video">`, picking the webm URL
	 * where the browser can play it. Skipped under Save-Data — the visitor has asked
	 * us not to pull bytes speculatively.
	 */
	private prefetchNext(index: number) {
		const n = this.clips.length;
		if (n < 2) return;
		if (this.saveData()) return;

		const next = this.clips[(index + 1) % n];
		if (this.prefersWebm === null) {
			const probe = document.createElement("video");
			this.prefersWebm = probe.canPlayType("video/webm") !== "";
		}
		const url = this.prefersWebm && next.srcWebm ? next.srcWebm : next.src;
		if (!url) return;

		if (!this.prefetchLink) {
			const link = document.createElement("link");
			link.rel = "prefetch";
			link.as = "video";
			// Match <dotted-grid>'s anonymous-CORS video request, so the cached
			// prefetch is reusable when the media is cross-origin.
			link.crossOrigin = "anonymous";
			document.head.appendChild(link);
			this.prefetchLink = link;
			this.listeners.push(() => {
				link.remove();
				this.prefetchLink = null;
			});
		}
		if (this.prefetchLink.getAttribute("href") !== url)
			this.prefetchLink.setAttribute("href", url);
	}

	/** True when the visitor has opted into reduced data usage. */
	private saveData(): boolean {
		const conn = (
			navigator as Navigator & { connection?: { saveData?: boolean } }
		).connection;
		return conn?.saveData === true;
	}

	/** Scroll the strip so clip `i`'s date sits at the fixed center marker. */
	private scrollToClip(i: number, animate: boolean) {
		const ruler = this.ruler;
		const strip = this.strip;
		if (!ruler || !strip) return;

		// Mid-scrub the pointer owns the strip offset (live-scrub select() calls land
		// here); don't re-center onto the clip or it would fight the finger. On
		// release `scrubbing` is cleared before the final select(), so the last clip
		// still settles + tweens normally.
		if (this.scrubbing) return;

		this.stripOffset = this.offsetFor(this.clipTimes[i], this.mainSize());

		const tween = animate && !this.reducedMotion?.matches;
		strip.classList.toggle("is-settling", tween);
		if (this.settleTimer !== null) clearTimeout(this.settleTimer);
		if (tween) {
			this.settleTimer = window.setTimeout(() => {
				strip.classList.remove("is-settling");
				this.settleTimer = null;
			}, SETTLE_MS);
		}

		this.refresh();
	}

	/**
	 * Publish how much of the host's BOTTOM edge this carousel's own overlay UI
	 * occupies, so a consumer that stacks content above it can reserve exactly that
	 * much room instead of hardcoding a guess.
	 *
	 * Three properties, all measured (never derived from a breakpoint):
	 *   --vc-ruler-extent      host bottom → ruler top. The ruler alone.
	 *   --vc-bottom-ui-extent  host bottom → the HIGHEST of (ruler top, caption top).
	 *   --vc-caption-h         the caption's own height, wraps included.
	 *
	 * --vc-caption-h exists so a consumer can STACK against the caption rather than
	 * beside it. The full-bleed hero puts the ruler directly above the caption, and the
	 * offset that lifts it there is the caption's height — which is not a constant: the
	 * text changes per clip and rewraps at every width. Publishing the measured value
	 * keeps that layout honest, in the same spirit as the two extents (a consumer should
	 * measure this, never restate a breakpoint constant).
	 *
	 * The `min()` over both boxes is the point: whichever protrudes further sets the
	 * reserve, so a caption that wraps to two lines is accounted for rather than
	 * assumed away. Both are only meaningful when the consumer has positioned this UI
	 * as a bottom-anchored overlay (the full-bleed hero); in the default in-flow
	 * layout the caption sits below the video and the numbers are simply its own box
	 * heights, which no one reads.
	 *
	 * Called from the ResizeObserver (ruler + caption) and after each select(), since
	 * the caption text — hence its wrap count — changes per clip. Writes are guarded
	 * on the last published value: an unguarded custom-property write from inside an
	 * RO callback logs "ResizeObserver loop completed with undelivered notifications".
	 */
	private publishMetrics() {
		const ruler = this.ruler;
		if (!ruler) return;

		// ORDER MATTERS, and getting it wrong is a silent, permanent staleness bug.
		//
		// --vc-caption-h is an INPUT to where a stacking consumer puts the ruler (the
		// hero lifts it by exactly this much to clear the caption). So it must be
		// written BEFORE the ruler is measured — otherwise rulerTop describes the
		// position the ruler is about to leave, and the extents below are published one
		// caption-height out of date.
		//
		// And nothing would ever correct them: this runs from a ResizeObserver, but the
		// consequence of the write is that the ruler MOVES, not that it resizes, so no
		// second callback is delivered. Measured before this ordering was fixed: a
		// two-line caption left --vc-bottom-ui-extent 27px short, and the hero's heading
		// group — which reserves exactly that much room — overlapped the ruler by 3px.
		//
		// The write forces a synchronous layout on the read that follows. That is the
		// point of doing it here, and it is guarded to real changes (below), so it costs
		// a reflow only when the caption's height has actually moved.
		const capRect = this.caption?.getBoundingClientRect();
		const capHeight = capRect?.height ?? 0;
		if (Math.abs(capHeight - this.lastCaptionH) > 0.5) {
			this.lastCaptionH = capHeight;
			this.style.setProperty("--vc-caption-h", `${capHeight.toFixed(1)}px`);
		}

		const hostBottom = this.getBoundingClientRect().bottom;
		const rulerTop = ruler.getBoundingClientRect().top;
		const rulerExtent = Math.max(0, hostBottom - rulerTop);

		// The caption may be display:none or absent; fall back to the ruler alone. Its
		// rect is RE-READ here rather than reusing the one above, which predates the
		// write and may therefore describe a stale position too.
		const capTop = this.caption?.getBoundingClientRect().top;
		const topMost =
			capTop !== undefined && capHeight > 0 ? Math.min(rulerTop, capTop) : rulerTop;
		const bottomExtent = Math.max(0, hostBottom - topMost);

		if (Math.abs(rulerExtent - this.lastRulerExtent) > 0.5) {
			this.lastRulerExtent = rulerExtent;
			this.style.setProperty("--vc-ruler-extent", `${rulerExtent.toFixed(1)}px`);
		}
		if (Math.abs(bottomExtent - this.lastBottomExtent) > 0.5) {
			this.lastBottomExtent = bottomExtent;
			this.style.setProperty(
				"--vc-bottom-ui-extent",
				`${bottomExtent.toFixed(1)}px`
			);
			// Custom properties inherit DOWNWARD only, so an ancestor (the hero layout
			// that needs to reserve this room) cannot read the host's property. Announce
			// it instead — same bubbling-event idiom as `dotted-grid:ended`.
			this.dispatchEvent(
				new CustomEvent("video-carousel:metrics", {
					bubbles: true,
					detail: { bottomUiExtent: bottomExtent, rulerExtent },
				})
			);
		}
	}

	/**
	 * Briefly dip the stage opacity around a src swap — the pre-shader way of hiding
	 * the moment a clip is exchanged.
	 *
	 * Skipped when the grid runs its own `xfade` transition, which now covers the swap
	 * per cell and far better: dipping as well would fade the whole stage (video AND
	 * caption) out and back IN FRONT OF that transition, reading as a flash before the
	 * effect rather than part of it. Also skipped for reduced motion.
	 *
	 * Kept for the no-xfade case, where a bare src swap would otherwise show a visible
	 * hitch.
	 */
	private crossfade() {
		if (!this.stage || this.reducedMotion?.matches) return;
		if (this.grid?.hasAttribute("xfade")) return;
		this.stage.classList.add("is-swapping");
		if (this.swapTimer !== null) clearTimeout(this.swapTimer);
		this.swapTimer = window.setTimeout(() => {
			this.stage?.classList.remove("is-swapping");
			this.swapTimer = null;
		}, SWAP_MS);
	}

	// --- render (strip offset + gentle magnification) ----------------------

	/**
	 * Coalesced to one write per frame: apply the strip's scroll offset, then a
	 * GENTLE length/opacity falloff on each tick measured by its screen distance
	 * from the fixed center marker — ticks near the marker are a touch longer and
	 * fuller, distant ones recede. This is the subtle fisheye, not a reposition.
	 */
	private refresh() {
		if (this.rafId !== null) return;
		this.rafId = requestAnimationFrame(() => {
			this.rafId = null;
			const ruler = this.ruler;
			const strip = this.strip;
			if (!ruler || !strip) return;

			void ruler;
			strip.style.transform = this.horizontal
				? `translateX(${this.stripOffset.toFixed(1)}px)`
				: `translateY(${this.stripOffset.toFixed(1)}px)`;

			// Republish the bottom-UI reserve on the same coalesced frame: the caption's
			// wrap count changes with the clip, and the ruler's box with the viewport.
			this.publishMetrics();

			const center = this.mainSize() / 2;
			for (let i = 0; i < this.tickEls.length; i++) {
				const tick = this.tickEls[i];
				const kind = tick.classList.contains("vc__tick--year")
					? TICK.year
					: TICK.cadence;
				// Screen position of this tick along the main axis = strip offset +
				// its position in the strip.
				const screen = this.stripOffset + this.tickY(this.tickTimes[i]);
				const dist = Math.abs(screen - center);

				const eased = smoothstep(1 - dist / MAGNIFY_SPREAD);
				const len = kind.base + (kind.max - kind.base) * MAGNIFY_GAIN * eased;
				tick.style.setProperty("--vc-tick-len", `${len.toFixed(1)}px`);

				const prox = Math.max(0, 1 - dist / FADE_SPREAD);
				const op = FADE_MIN + (1 - FADE_MIN) * prox;
				tick.style.setProperty("--vc-tick-op", op.toFixed(2));
			}
		});
	}
}

if (
	typeof customElements !== "undefined" &&
	!customElements.get("video-carousel")
) {
	customElements.define("video-carousel", VideoCarouselElement);
}
