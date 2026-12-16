// Remote desktop control: the phone shows the whole desktop screen and drives
// its mouse and keyboard. Frames arrive as JPEG over the relay ('screen-frame',
// a watched STREAM_EVENT — it flows only while this tab is focused); touches map
// to OS-level clicks/scrolls and the key bar to real keystrokes, injected on the
// desktop through nut-js. Nothing runs on the phone; this is a remote control
// with a live picture. See src/main/remote-control.js.
//
// Two pointer modes, following the AnyDesk/TeamViewer conventions:
// - Touch (absolute): a tap clicks where you touched, a long press then release
//   right-clicks, a long press then move drags, two fingers scroll or pinch.
// - Trackpad (relative): the finger moves the cursor like a laptop trackpad; a
//   tap clicks at the cursor, a two-finger tap right-clicks, a long press then
//   move drags, two fingers scroll or pinch.
// The key bar adds what a touch keyboard hasn't got — arrows, Esc/Tab, and
// sticky Ctrl/Alt/Shift/Meta so combos like Ctrl+C work.
//
// None of the gestures are discoverable by looking, so a card explaining them
// appears on first use (remembered in SecureStore) and the action bar's "?"
// brings it back.
//
// The soft keyboard must not disturb the picture: while it is up, a frame area
// that only got shorter is a transient layout (lib/frame-layout.js) — zoom is kept
// and the desktop capture isn't re-opened. On iOS, where the keyboard overlays the
// window instead of resizing it, the screen pads itself above the keyboard so the
// key bar and action bar stay reachable.
import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  View, Text, TextInput, Image, Pressable, PanResponder, ActivityIndicator, ScrollView, StyleSheet, PixelRatio,
  Animated, Keyboard, Platform,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useBottomTabBarHeight } from '@react-navigation/bottom-tabs';
import Ionicons from '@expo/vector-icons/Ionicons';
import { Mouse, Pointer, Volume2, VolumeX } from 'lucide-react-native';
import { WebView } from 'react-native-webview';
import * as SecureStore from 'expo-secure-store';
import { useConnection } from '../api/context';
import { storageKey } from '../api/storage';
import ScreenHeader from '../components/ScreenHeader';
import { ErrorState } from '../components/ui';
import { showToast } from '../components/feedback';
import { useRemoteTyping, type TypedEdit } from '../components/useRemoteTyping';
import { classifyLayoutChange } from '../lib/frame-layout';
import { color, font, radius, space, shadow } from '../theme';

type DisplayInfo = { id: string; label: string; primary: boolean };
type OpenResult = {
  id: string; platform: string; screenW: number; screenH: number; input: boolean;
  warnings: string[]; displays: DisplayInfo[]; display: string | null;
};
type Region = { x: number; y: number; w: number; h: number };
type Frame = {
  seq: number; w: number; h: number; region: Region | null;
  cursor: { cx: number; cy: number } | null; b64: string;
};
type ReadyFrame = Frame & { uri: string };
type ControlCanvasHandle = {
  push: (f: ReadyFrame) => void;
  clear: () => void;
  clearShown: () => void;
};

// A frame may depict only a sub-rect of the screen (region streaming while
// zoomed); these are the implied *full-screen* pixel dims all layout math runs
// on, so region and full frames share one coordinate space.
const impliedFull = (f: Frame) => ({ fw: f.w / (f.region?.w ?? 1), fh: f.h / (f.region?.h ?? 1) });

// Hard cap on the streamed width, in desktop px. Frames are JPEG-in-base64 on
// the shared relay socket, so the desktop is always captured at a downscale —
// never its native resolution — and this cap keeps a frame tens of KB.
const MAX_CAPTURE_W = 640;
const FPS = 5;

// Auto-select the stream resolution on the phone's behalf: request the frame
// area's *physical* pixels (logical size × device pixel ratio) so the picture is
// as crisp as this specific screen can show, but never above MAX_CAPTURE_W. A
// low-DPI phone asks for less, a Retina phone for more — the desktop only ever
// captures what the phone asks for (clamped its side too), so the wire size
// tracks the device automatically instead of a fixed guess.
function pickCapture(w: number, h: number): { width: number; height: number; maxFps: number } | null {
  if (!w || !h) return null;
  const width = Math.min(MAX_CAPTURE_W, Math.round(w * PixelRatio.get()));
  return { width, height: Math.round((h / w) * width), maxFps: FPS };
}
// Distance from the *grant point* a finger may wander and still count as a tap.
// Measured from the origin, never between consecutive move events: a slow drift
// of 2px per event adds up to a real drag while no single event ever exceeds it.
const TAP_SLOP = 8;
const PINCH_SLOP = 12; // inter-finger distance change before a 2-finger gesture becomes pinch
const MIN_ZOOM = 1;
const MAX_ZOOM = 5;
const LONG_PRESS_MS = 500;
const MOVE_THROTTLE_MS = 60; // live cursor-move sends while a finger drags
const CURSOR_SIZE = 12; // on-screen px, held constant regardless of zoom
const SCROLL_FLUSH_MS = 50;
const SCROLL_GAIN = 1.4; // finger px → wheel notches; a screen drag should scroll more than 1:1
// A frame-area layout is acted on only once it has held this long: Android reports
// the keyboard's resize and the keyboard itself in either order, so deciding on
// the first layout alone would mistake a keyboard for a real resize.
const LAYOUT_SETTLE_MS = 250;
// Set once the gesture card has been dismissed.
const KEY_GESTURE_HINT_SEEN = storageKey('controlGestureHintSeen');

type Mod = 'ctrl' | 'alt' | 'shift' | 'meta';
const MOD_ORDER: Mod[] = ['ctrl', 'alt', 'shift', 'meta'];

type PointerMode = 'touch' | 'trackpad';

// Hidden audio player: system-audio webm/opus chunks from the desktop are
// appended into a MediaSource. `sequence` mode lets a restarted recorder's
// fresh header splice in; playback chases the live edge so latency can't
// accumulate, and old buffer is trimmed so memory can't.
const AUDIO_HTML = `<!doctype html><audio id="a" autoplay></audio><script>
var a = document.getElementById('a');
var ms = new MediaSource();
var sb = null; var q = [];
a.src = URL.createObjectURL(ms);
ms.addEventListener('sourceopen', function () {
  sb = ms.addSourceBuffer('audio/webm;codecs=opus');
  sb.mode = 'sequence';
  sb.addEventListener('updateend', pump);
});
function pump() {
  if (!sb || sb.updating) return;
  if (q.length) { try { sb.appendBuffer(q.shift()); } catch (e) {} }
  if (!a.buffered.length) return;
  var end = a.buffered.end(a.buffered.length - 1);
  if (end - a.currentTime > 1.5) a.currentTime = end - 0.3;
  if (!sb.updating && end - a.buffered.start(0) > 30) { try { sb.remove(0, end - 10); } catch (e) {} }
  a.play().catch(function () {});
}
window.pushChunk = function (b64) {
  if (!sb && q.length >= 10) return;
  var bin = atob(b64); var u8 = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  if (q.length >= 20) q.shift();
  q.push(u8.buffer); pump();
};
</script>`;

const AUDIO_SOURCE = { html: AUDIO_HTML };

export default function ControlScreen() {
  const tabBarHeight = useBottomTabBarHeight();
  const { conn, state } = useConnection();
  const [info, setInfo] = useState<OpenResult | null>(null);
  const canvasRef = useRef<ControlCanvasHandle>(null);
  const [view, setView] = useState({ w: 0, h: 0, x: 0, y: 0 });
  const [mods, setMods] = useState<Set<Mod>>(new Set());
  const [mode, setMode] = useState<PointerMode>('touch');
  const [typing, setTyping] = useState(false);
  const [sound, setSound] = useState(false);
  const [audioWarn, setAudioWarn] = useState<string | null>(null);
  const audioView = useRef<WebView>(null);
  // Why the last control-open failed, shown with a retry while there's no picture.
  const [openError, setOpenError] = useState<string | null>(null);
  // iOS only: how far the keyboard reaches above the tab bar — the screen pads its
  // bottom by this so the key bar and action bar ride above the keyboard.
  const [keyboardInset, setKeyboardInset] = useState(0);
  const [hintOpen, setHintOpen] = useState(false);

  const viewRef = useRef(view);
  viewRef.current = view;
  // The PanResponder is built once, so anything its handlers read must come from
  // a ref — otherwise they close over the first render's null frame/conn and no
  // gesture ever emits an event (the key bar escapes this: its handlers are
  // recreated every render). frame + conn are the two that change after mount.
  const frameRef = useRef<ReadyFrame | null>(null);
  const connRef = useRef(conn);
  connRef.current = conn;
  const modsRef = useRef(mods);
  modsRef.current = mods;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // Trackpad mode's virtual cursor, in normalized screen coords. Seeded from
  // the desktop's reported cursor between gestures, then driven by finger
  // deltas — moves are still sent as absolute positions, so the desktop side
  // needs nothing new.
  const vPos = useRef({ x: 0.5, y: 0.5 });
  // The trackpad cursor the user *sees*: a local overlay driven straight by the
  // gesture through an Animated value (setValue, no re-render), so it tracks
  // the finger instantly instead of waiting for the ~5fps frame round-trip.
  // The desktop's real cursor catches up underneath and is hidden in trackpad
  // mode to avoid showing a laggy twin.
  const localCursor = useRef(new Animated.ValueXY({ x: -100, y: -100 })).current;
  // Place the local cursor overlay at vPos, in full-screen layout coords (the
  // overlay lives inside the zoomed wrapper, so the zoom transform applies).
  const syncLocalCursor = useCallback(() => {
    const f = frameRef.current; const { w, h } = viewRef.current;
    if (!f || !w || !h) return;
    const { fw, fh } = impliedFull(f);
    const s = Math.min(w / fw, h / fh);
    const dw = fw * s; const dh = fh * s;
    localCursor.setValue({
      x: (w - dw) / 2 + vPos.current.x * dw - CURSOR_SIZE / 2,
      y: (h - dh) / 2 + vPos.current.y * dh - CURSOR_SIZE / 2,
    });
  }, [localCursor]);
  const infoRef = useRef<OpenResult | null>(null);
  infoRef.current = info;
  const displayRef = useRef<string | null>(null); // which desktop display to capture

  // Client-side view zoom/pan of the streamed frame. Applied as a transform on a
  // wrapper View around the Image+Cursor; RN scales about the view's center, so
  // all math here uses center-origin: screen = center + scale*(p - center) + t.
  const [zoom, setZoom] = useState({ scale: 1, tx: 0, ty: 0 });
  const zoomRef = useRef(zoom);

  // Region streaming: tell the desktop which part of the screen is actually
  // visible so it streams only that rect, at this viewport's pixel budget —
  // zooming in raises effective density (up to the display's native px) instead
  // of magnifying a fixed-resolution frame. Debounced so a pinch doesn't spam.
  const regionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendRegion = useCallback(() => {
    regionTimer.current = null;
    const c = connRef.current;
    if (!c || c.state !== 'ready') return;
    const { w, h } = viewRef.current;
    const cap = pickCapture(w, h);
    const inf = infoRef.current;
    if (!cap || !inf?.screenW || !inf?.screenH) return;
    const z = zoomRef.current;
    if (z.scale <= 1.001) { c.send('control-region', { ...cap }); return; }
    // Viewport corners → inverse zoom → normalized screen coords (same letterbox
    // math as toNorm, using the screen's aspect).
    const s = Math.min(w / inf.screenW, h / inf.screenH);
    const dw = inf.screenW * s; const dh = inf.screenH * s;
    const ox = (w - dw) / 2; const oy = (h - dh) / 2;
    const inv = (lx: number, ly: number) => ({
      x: (w / 2 + (lx - z.tx - w / 2) / z.scale - ox) / dw,
      y: (h / 2 + (ly - z.ty - h / 2) / z.scale - oy) / dh,
    });
    const a = inv(0, 0); const b = inv(w, h);
    const x = Math.max(0, a.x); const y = Math.max(0, a.y);
    c.send('control-region', {
      x, y, w: Math.min(1, b.x) - x, h: Math.min(1, b.y) - y, ...cap,
    });
  }, []);
  const queueRegion = useCallback(() => {
    if (regionTimer.current) clearTimeout(regionTimer.current);
    regionTimer.current = setTimeout(sendRegion, 200);
  }, [sendRegion]);

  const applyZoom = useCallback((scale: number, tx: number, ty: number) => {
    const { w, h } = viewRef.current;
    const s = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
    let z;
    if (s <= 1.001) {
      z = { scale: 1, tx: 0, ty: 0 };
    } else {
      // Keep the scaled content covering the viewport: the wrapper (w×h) scaled
      // s about its center overflows by (s-1)*w/2 per side, which bounds tx/ty.
      const mx = ((s - 1) * w) / 2; const my = ((s - 1) * h) / 2;
      z = { scale: s, tx: Math.min(mx, Math.max(-mx, tx)), ty: Math.min(my, Math.max(-my, ty)) };
    }
    zoomRef.current = z;
    setZoom(z);
    queueRegion();
  }, [queueRegion]);
  // frameArea's absolute screen position, so multi-touch pageX/pageY can be
  // mapped into frameArea-local coords (locationX is unreliable with 2 touches).
  // Measured once at layout as a seed, then re-calibrated from each gesture's
  // grant event (pageY − locationY of the same touch) — measureInWindow's
  // window coords drift on Android (status bar / late bars above the frame
  // area), which showed up as taps landing below the finger while zoomed.
  const frameAreaEl = useRef<View>(null);
  const pageOffset = useRef({ x: 0, y: 0 });
  const lastSeq = useRef(0);
  const keyInput = useRef<TextInput>(null);
  // Whether a control-open is in flight or succeeded for this focus.
  const opened = useRef(false);
  // The frame-area size last acted on (zoom clamp, capture size); see settleLayout.
  const stableSize = useRef<{ w: number; h: number } | null>(null);
  const keyboardVisible = useRef(false);
  const layoutTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const applyInfo = useCallback((r: OpenResult) => {
    displayRef.current = r.display;
    // Every control-open restarts the desktop's frame counter at 0, so the
    // stale-frame guard must restart too — otherwise every frame after a
    // display switch is dropped as "out of order" and the picture never
    // changes.
    lastSeq.current = 0;
    setInfo(r);
  }, []);

  const metaKey = infoRef.current?.platform === 'darwin' ? 'meta' : 'ctrl';

  const send = useCallback((events: unknown[]) => {
    if (events.length) connRef.current?.send('control-input', { events });
  }, []);

  const activeMods = useCallback(() => MOD_ORDER.filter((m) => modsRef.current.has(m)), []);

  // The size the desktop should render at, auto-picked from the current frame
  // area and this device's pixel density.
  const captureSize = useCallback(() => {
    const { w, h } = viewRef.current;
    return pickCapture(w, h);
  }, []);

  // (Re)start the desktop capture at the current frame-area size. A failure with
  // no picture yet replaces the spinner with an error + retry; with a picture
  // already up (a display switch, a rotation) the stream carries on and a toast
  // says the change didn't take.
  const openControl = useCallback(() => {
    const size = captureSize();
    const c = connRef.current;
    if (!c || c.state !== 'ready' || !size) return;
    opened.current = true;
    setOpenError(null);
    c.req<OpenResult>('control-open', { ...size, display: displayRef.current }).then(applyInfo).catch((err: unknown) => {
      const message = err instanceof Error && err.message ? err.message : 'The desktop did not answer.';
      if (frameRef.current) {
        showToast({ message: `Couldn't update the desktop stream: ${message}`, tone: 'error' });
      } else {
        opened.current = false;
        setOpenError(message);
      }
    });
  }, [captureSize, applyInfo]);

  // Switch which desktop monitor streams; the desktop re-points capture and
  // injection at it and echoes back the new geometry.
  const chooseDisplay = useCallback((id: string) => {
    displayRef.current = id;
    canvasRef.current?.clearShown(); // don't underlay the old display's last frame
    applyZoom(1, 0, 0); // zoom (and its streamed region) is per-display
    openControl();
  }, [openControl, applyZoom]);

  // Act on the frame area's size once it has settled. A keyboard-driven change
  // (height only, keyboard up) is ignored: the zoom stays and the capture keeps
  // its keyboard-free size. A real resize (first layout, rotation) re-fits the
  // zoom and re-opens the capture at the new size.
  const settleLayout = useCallback(() => {
    layoutTimer.current = null;
    const { w, h } = viewRef.current;
    if (!w || !h) return;
    const change = classifyLayoutChange(stableSize.current, { w, h }, keyboardVisible.current);
    if (change === 'keyboard') return;
    if (change === 'resize') {
      const firstLayout = !stableSize.current;
      stableSize.current = { w, h };
      if (!firstLayout) applyZoom(1, 0, 0); // a resized viewport invalidates the pan clamp
      openControl();
    } else if (!opened.current) {
      openControl();
    }
  }, [applyZoom, openControl]);

  const scheduleLayoutSettle = useCallback(() => {
    if (layoutTimer.current) clearTimeout(layoutTimer.current);
    layoutTimer.current = setTimeout(settleLayout, LAYOUT_SETTLE_MS);
  }, [settleLayout]);

  // Track the keyboard so the layouts it causes are known to be transient. iOS's
  // "will" events land before the layout they cause; Android only has "did",
  // which can trail the resize — the settle delay covers that. Hiding re-settles
  // (in case the size changed for real meanwhile) and blurs the key catcher:
  // dismissing the keyboard with the system back gesture doesn't blur it, which
  // would leave the Type button stuck on.
  useEffect(() => {
    const ios = Platform.OS === 'ios';
    const show = Keyboard.addListener(ios ? 'keyboardWillShow' : 'keyboardDidShow', (e) => {
      keyboardVisible.current = true;
      if (ios) setKeyboardInset(Math.max(0, e.endCoordinates.height - tabBarHeight));
    });
    const hide = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', () => {
      keyboardVisible.current = false;
      if (ios) setKeyboardInset(0);
      keyInput.current?.blur();
      scheduleLayoutSettle();
    });
    return () => { show.remove(); hide.remove(); };
  }, [tabBarHeight, scheduleLayoutSettle]);

  // First use: explain the gestures once. A storage failure just shows it again.
  useEffect(() => {
    SecureStore.getItemAsync(KEY_GESTURE_HINT_SEEN)
      .then((seen) => { if (seen !== '1') setHintOpen(true); })
      .catch(() => setHintOpen(true));
  }, []);
  const dismissHint = () => {
    setHintOpen(false);
    SecureStore.setItemAsync(KEY_GESTURE_HINT_SEEN, '1').catch(() => {});
  };

  // Focused + connected: start the desktop capture and watch its frames.
  // Blurred: stop watching and tell the desktop to stop capturing.
  useFocusEffect(useCallback(() => {
    if (!conn || state !== 'ready') return undefined;
    lastSeq.current = 0;
    opened.current = false;
    openControl();
    const unwatch = conn.watch('screen-frame', 'main');
    const offFrame = conn.on('screen-frame', (f: Frame) => {
      if (f.seq <= lastSeq.current) return; // out-of-order frame is stale
      lastSeq.current = f.seq;
      const ready: ReadyFrame = { ...f, uri: `data:image/jpeg;base64,${f.b64}` };
      frameRef.current = ready;
      // Between gestures, keep the trackpad's virtual cursor pinned to where
      // the desktop says the cursor really is — mid-gesture the lagging frame
      // would yank it backwards, so the gesture owns it then.
      if (f.cursor && !gesture.current.active) {
        vPos.current = { x: f.cursor.cx, y: f.cursor.cy };
        syncLocalCursor();
      }
      canvasRef.current?.push(ready);
    });
    return () => {
      if (regionTimer.current) { clearTimeout(regionTimer.current); regionTimer.current = null; }
      if (layoutTimer.current) { clearTimeout(layoutTimer.current); layoutTimer.current = null; }
      if (scrollTimer.current) { clearTimeout(scrollTimer.current); scrollTimer.current = null; }
      clearLong();
      opened.current = false;
      offFrame();
      unwatch();
      conn.send('control-close');
      frameRef.current = null;
      canvasRef.current?.clear();
    };
  }, [conn, state, openControl]));

  // Sound: while enabled and focused, ask the desktop to capture system audio
  // and feed its chunks into the hidden player. Toggling off (or blurring the
  // tab) tears capture down; the WebView remounts per toggle (key={}), so each
  // listen starts from a fresh MediaSource matching the fresh recorder.
  useFocusEffect(useCallback(() => {
    if (!sound || !conn || state !== 'ready') return undefined;
    conn.req<{ ok: boolean; warning?: string }>('audio-open').then((r) => {
      if (!r?.ok) {
        setSound(false);
        setAudioWarn(r?.warning ?? 'System audio streaming is unavailable.');
      }
    }).catch(() => setSound(false));
    const unwatch = conn.watch('audio-chunk', 'main');
    let last = 0;
    const off = conn.on('audio-chunk', (c: { seq: number; b64: string }) => {
      if (c.seq <= last) return;
      last = c.seq;
      audioView.current?.injectJavaScript(`window.pushChunk("${c.b64}");true;`);
    });
    return () => {
      off();
      unwatch();
      conn.send('audio-close');
    };
  }, [sound, conn, state]));

  // The image is `contain`ed in the frame area, so it may be letterboxed on one
  // axis. Map a touch in view px to 0..1 of the *image*, dropping touches that
  // land on the bars.
  const toNorm = useCallback((locX: number, locY: number): { x: number; y: number } | null => {
    const f = frameRef.current; const { w, h } = viewRef.current;
    if (!f || !w || !h) return null;
    // Invert the view zoom/pan first: the touch lands in frameArea coords, the
    // image lives in the (center-scaled, translated) wrapper's coords.
    const z = zoomRef.current;
    if (z.scale !== 1 || z.tx || z.ty) {
      locX = w / 2 + (locX - z.tx - w / 2) / z.scale;
      locY = h / 2 + (locY - z.ty - h / 2) / z.scale;
    }
    const { fw, fh } = impliedFull(f);
    const scale = Math.min(w / fw, h / fh);
    const dw = fw * scale; const dh = fh * scale;
    const ox = (w - dw) / 2; const oy = (h - dh) / 2;
    const x = (locX - ox) / dw; const y = (locY - oy) / dh;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  }, []);

  // Finger delta in view px → normalized screen delta, honouring the current
  // letterbox scale and view zoom so 1 finger-px always moves the cursor 1
  // displayed-px, whatever the zoom level.
  const normDelta = useCallback((dx: number, dy: number): { x: number; y: number } => {
    const f = frameRef.current; const { w, h } = viewRef.current;
    if (!f || !w || !h) return { x: 0, y: 0 };
    const { fw, fh } = impliedFull(f);
    const s = Math.min(w / fw, h / fh) * zoomRef.current.scale;
    return { x: dx / (fw * s), y: dy / (fh * s) };
  }, []);

  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

  // Scroll accumulation, flushed on a cadence so a fling is a few batched wheels.
  const scrollAcc = useRef({ dx: 0, dy: 0 });
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushScroll = useCallback(() => {
    scrollTimer.current = null;
    const { dx, dy } = scrollAcc.current;
    scrollAcc.current = { dx: 0, dy: 0 };
    if (dx || dy) send([{ k: 'scroll', dx, dy }]);
  }, [send]);

  const gesture = useRef({
    start: { x: 0, y: 0 }, last: { x: 0, y: 0 },
    moved: false, twoFinger: false, dragging: false, panning: false,
    active: false, longPressed: false, pressNorm: null as { x: number; y: number } | null,
    // Two-finger classification: 'none' until the fingers either spread/close
    // (pinch) or travel together (scroll); the first verdict sticks for the
    // whole gesture.
    twoMode: 'none' as 'none' | 'pinch' | 'scroll',
    startDist: 0, lastDist: 0, lastMid: { x: 0, y: 0 }, startMid: { x: 0, y: 0 },
    lastMoveSent: 0, longTimer: null as ReturnType<typeof setTimeout> | null,
  });

  const touchGeom = (touches: readonly { pageX: number; pageY: number }[]) => {
    const [a, b] = touches;
    return {
      dist: Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY),
      mid: {
        x: (a.pageX + b.pageX) / 2 - pageOffset.current.x,
        y: (a.pageY + b.pageY) / 2 - pageOffset.current.y,
      },
    };
  };

  // Touch position in frameArea coords. Never locationX/Y: RN reports those
  // relative to the child actually touched — the Image is absolutely positioned
  // inside a scaled wrapper, so they'd be offset by its rect and zoom. pageX/Y
  // is the finger's window position regardless of children or transforms.
  const localPoint = (e: { pageX: number; pageY: number }) => ({
    x: e.pageX - pageOffset.current.x,
    y: e.pageY - pageOffset.current.y,
  });

  const clearLong = () => {
    if (gesture.current.longTimer) { clearTimeout(gesture.current.longTimer); gesture.current.longTimer = null; }
  };

  useEffect(() => () => {
    if (regionTimer.current) { clearTimeout(regionTimer.current); regionTimer.current = null; }
    if (layoutTimer.current) { clearTimeout(layoutTimer.current); layoutTimer.current = null; }
    if (scrollTimer.current) { clearTimeout(scrollTimer.current); scrollTimer.current = null; }
    if (gesture.current.longTimer) { clearTimeout(gesture.current.longTimer); gesture.current.longTimer = null; }
  }, []);

  // Only while there's a picture: without one the area holds the loading/error
  // state, whose retry button must get its own taps.
  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => !!frameRef.current,
    onMoveShouldSetPanResponder: () => !!frameRef.current,
    onPanResponderGrant: (evt) => {
      const g = gesture.current;
      // Self-calibrate the window→frameArea offset from this very touch: it
      // carries both window (pageX/Y) and frameArea-local (locationX/Y) coords,
      // so their difference is the exact current offset. The zoomWrap children
      // are pointerEvents="none", which keeps frameArea the touch target —
      // otherwise locationX/Y would be relative to the scaled Image instead.
      const ne = evt.nativeEvent;
      if (Number.isFinite(ne.locationX) && Number.isFinite(ne.locationY)) {
        pageOffset.current = { x: ne.pageX - ne.locationX, y: ne.pageY - ne.locationY };
      }
      g.moved = false;
      g.active = true;
      g.twoFinger = evt.nativeEvent.touches.length >= 2;
      g.dragging = false;
      g.panning = false;
      g.longPressed = false;
      g.pressNorm = null;
      g.twoMode = 'none';
      g.lastDist = 0;
      g.last = localPoint(evt.nativeEvent);
      g.start = g.last;
      clearLong();
      if (g.twoFinger) {
        const { dist, mid } = touchGeom(evt.nativeEvent.touches);
        g.startDist = dist; g.lastDist = dist; g.lastMid = mid; g.startMid = mid;
      } else if (modeRef.current === 'trackpad') {
        // Trackpad: the press point doesn't matter, only deltas. Arm the
        // long-press so hold-then-move becomes a drag from the cursor.
        g.longTimer = setTimeout(() => {
          g.longTimer = null;
          if (!g.moved) g.longPressed = true;
        }, LONG_PRESS_MS);
      } else {
        const n = toNorm(g.last.x, g.last.y);
        if (!n && zoomRef.current.scale > 1) {
          // Touch on the letterbox/border while zoomed: drag pans the view.
          g.panning = true;
        } else if (n) {
          g.pressNorm = n;
          // AnyDesk-style long press: hold then release right-clicks, hold
          // then move drags from the press point.
          g.longTimer = setTimeout(() => {
            g.longTimer = null;
            if (!g.moved) g.longPressed = true;
          }, LONG_PRESS_MS);
        }
      }
    },
    onPanResponderMove: (evt) => {
      const g = gesture.current;
      const touches = evt.nativeEvent.touches.length;
      const { x, y } = localPoint(evt.nativeEvent);
      const dx = x - g.last.x; const dy = y - g.last.y;
      if (!g.moved && Math.hypot(x - g.start.x, y - g.start.y) > TAP_SLOP) { g.moved = true; clearLong(); }

      if (touches >= 2 || g.twoFinger) {
        g.twoFinger = true;
        clearLong();
        if (touches >= 2) {
          const { dist, mid } = touchGeom(evt.nativeEvent.touches);
          if (!g.lastDist) { // second finger landed after grant
            g.startDist = dist; g.startMid = mid; g.lastMid = mid;
          } else if (g.twoMode === 'none') {
            if (Math.abs(dist - g.startDist) > PINCH_SLOP) g.twoMode = 'pinch';
            else if (Math.hypot(mid.x - g.startMid.x, mid.y - g.startMid.y) > PINCH_SLOP) g.twoMode = 'scroll';
          }
          if (g.twoMode === 'pinch' && g.lastDist) {
            // Focal-point zoom: keep the content point under the (moving) focal
            // fixed. With center-origin transform screen = c + s*(p-c) + t, the
            // point under the previous focal F0 is p-c = (F0 - t0 - c)/s0, and
            // pinning it under the new focal F1 gives t1 = F1 - c - s1*(p-c).
            const z = zoomRef.current;
            const { w, h } = viewRef.current;
            const s1 = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z.scale * (dist / g.lastDist)));
            const r = s1 / z.scale;
            applyZoom(
              s1,
              mid.x - w / 2 - r * (g.lastMid.x - z.tx - w / 2),
              mid.y - h / 2 - r * (g.lastMid.y - z.ty - h / 2),
            );
          }
          g.lastDist = dist; g.lastMid = mid;
        }
        if (g.twoMode === 'scroll') {
          scrollAcc.current.dx += Math.round(dx * SCROLL_GAIN);
          scrollAcc.current.dy += Math.round(dy * SCROLL_GAIN);
          if (!scrollTimer.current) scrollTimer.current = setTimeout(flushScroll, SCROLL_FLUSH_MS);
        }
        g.last = { x, y };
        return;
      }
      g.last = { x, y };
      if (g.panning) {
        const z = zoomRef.current;
        applyZoom(z.scale, z.tx + dx, z.ty + dy);
        return;
      }
      if (modeRef.current === 'trackpad') {
        // Relative: the finger nudges the virtual cursor. Inside the tap slop
        // nothing moves at all — a finger always rolls a pixel or two while
        // tapping, and letting that through drifts the cursor off the target
        // the user aimed at before the click lands.
        if (!g.moved) return;
        // A completed long press turns the first *real* move (past the slop)
        // into a left-button drag from the cursor.
        const d = normDelta(dx, dy);
        vPos.current = { x: clamp01(vPos.current.x + d.x), y: clamp01(vPos.current.y + d.y) };
        syncLocalCursor();
        if (g.longPressed && !g.dragging) {
          g.dragging = true;
          send([{ k: 'down', x: vPos.current.x, y: vPos.current.y, button: 'left' }]);
        }
        const now = Date.now();
        if (now - g.lastMoveSent >= MOVE_THROTTLE_MS) {
          g.lastMoveSent = now;
          send([{ k: 'move', x: vPos.current.x, y: vPos.current.y }]);
        }
        return;
      }
      // Touch: a completed long press turns the first move into a drag from the
      // press point (button down there, then the cursor tracks the finger).
      if (g.longPressed && g.moved && !g.dragging && g.pressNorm) {
        g.dragging = true;
        send([{ k: 'down', x: g.pressNorm.x, y: g.pressNorm.y, button: 'left' }]);
      }
      // Move the cursor there live (throttled) so the user sees where a click
      // will land, and so a drag tracks the finger.
      const n = toNorm(x, y);
      const now = Date.now();
      if (n && now - g.lastMoveSent >= MOVE_THROTTLE_MS) {
        g.lastMoveSent = now;
        send([{ k: 'move', x: n.x, y: n.y }]);
      }
    },
    onPanResponderRelease: () => {
      const g = gesture.current;
      clearLong();
      if (scrollTimer.current) { clearTimeout(scrollTimer.current); flushScroll(); }
      const trackpad = modeRef.current === 'trackpad';
      if (g.dragging) {
        const end = trackpad ? vPos.current : toNorm(g.last.x, g.last.y);
        send(end
          ? [{ k: 'move', x: end.x, y: end.y }, { k: 'up', button: 'left' }]
          : [{ k: 'up', button: 'left' }]);
      } else if (g.twoFinger) {
        // Two-finger tap (no scroll/pinch happened) right-clicks at the cursor
        // — the trackpad convention; touch mode right-clicks via long press.
        if (trackpad && g.twoMode === 'none' && !g.moved) {
          send([{ k: 'tap', x: vPos.current.x, y: vPos.current.y, button: 'right', mods: activeMods() }]);
        }
      } else if (!g.panning && !g.moved) {
        const p = trackpad ? vPos.current : (g.longPressed ? g.pressNorm : toNorm(g.last.x, g.last.y));
        if (p) send([{ k: 'tap', x: p.x, y: p.y, button: g.longPressed ? 'right' : 'left', mods: activeMods() }]);
      }
      g.active = false; g.longPressed = false; g.pressNorm = null;
      g.twoFinger = false; g.dragging = false; g.panning = false; g.twoMode = 'none';
    },
    onPanResponderTerminate: () => {
      const g = gesture.current;
      clearLong();
      if (g.dragging) send([{ k: 'up', button: 'left' }]); // never leave the button stuck down
      g.active = false; g.longPressed = false; g.pressNorm = null;
      g.dragging = false; g.panning = false; g.twoMode = 'none';
    },
  })).current;

  const doubleClick = () => {
    const g = gesture.current;
    const n = modeRef.current === 'trackpad' ? vPos.current : toNorm(g.last.x, g.last.y);
    if (n) send([{ k: 'tap', x: n.x, y: n.y, button: 'left', double: true, mods: activeMods() }]);
  };

  // Sticky-once: a modifier chorded into a key press releases after it fires. The
  // ref is cleared too, so the rest of a multi-key burst (one keyboard change can
  // carry several edits) doesn't chord with it as well.
  const releaseMods = () => {
    if (!modsRef.current.size) return;
    modsRef.current = new Set();
    setMods(new Set());
  };

  const pressKey = (key: string) => {
    send([{ k: 'key', key, mods: activeMods() }]);
    releaseMods();
  };

  // First tap arms a modifier for the next key (a chord like Ctrl+C). A second
  // tap on an already-armed modifier presses it on its own — a lone modifier
  // never chords into a following key, and this is the only way to fire Win
  // (open Start) or Alt by itself.
  const toggleMod = (m: Mod) => {
    if (modsRef.current.has(m)) {
      send([{ k: 'key', key: m, mods: [] }]);
      setMods((prev) => { const next = new Set(prev); next.delete(m); return next; });
    } else {
      setMods((prev) => { const next = new Set(prev); next.add(m); return next; });
    }
  };

  // The live layout always drives the letterbox math (touches must land where the
  // picture is drawn now); what the size change *means* is decided once it settles.
  const onFrameLayout = (e: any) => {
    const { width, height, x, y } = e.nativeEvent.layout;
    const next = { w: width, h: height, x, y };
    viewRef.current = next; // settleLayout may run before the re-render
    setView(next);
    frameAreaEl.current?.measureInWindow((px, py) => { pageOffset.current = { x: px, y: py }; });
    syncLocalCursor(); // the letterbox rect moved with the viewport
    scheduleLayoutSettle();
  };

  // Free typing: the hidden input turns the soft keyboard into keystrokes. Its
  // changes are diffed (see useRemoteTyping) rather than read from onKeyPress,
  // which many Android keyboards never fire per character.
  const typingInput = useRemoteTyping((edits: TypedEdit[]) => {
    for (const edit of edits) {
      if (edit.kind === 'backspace') pressKey('backspace');
      else if (edit.kind === 'enter') pressKey('enter');
      else if (edit.text === ' ') pressKey('space');
      else {
        send([{ k: 'text', text: edit.text, mods: activeMods() }]);
        releaseMods();
      }
    }
  });

  const displayList = info?.displays ?? [];

  return (
    <View style={[styles.fill, { paddingBottom: keyboardInset }]}>
      <ScreenHeader title="Control" compact />

      {displayList.length > 1 ? (
        <View style={styles.displayBar}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.displayRow}>
            {displayList.map((d) => {
              const on = d.id === (info?.display ?? displayRef.current);
              return (
                <Pressable
                  key={d.id}
                  style={[styles.displayChip, on && styles.displayChipOn]}
                  onPress={() => chooseDisplay(d.id)}
                  hitSlop={{ top: 7, bottom: 7 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Show display ${d.label}`}
                  accessibilityState={{ selected: on }}
                >
                  <Ionicons name="desktop-outline" size={13} color={on ? '#fff' : color.muted} />
                  <Text style={[styles.displayChipText, on && styles.displayChipTextOn]}>{d.label}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {(info?.warnings?.length || audioWarn) ? (
        <View style={styles.warn}>
          {[...(info?.warnings ?? []), ...(audioWarn ? [audioWarn] : [])].map((w) => (
            <Text key={w} style={styles.warnText}>{w}</Text>
          ))}
        </View>
      ) : null}

      <View style={styles.frameWrap}>
      <View ref={frameAreaEl} style={styles.frameArea} onLayout={onFrameLayout} {...pan.panHandlers}>
        <ControlCanvas
          ref={canvasRef}
          view={view}
          zoom={zoom}
          mode={mode}
          localCursor={localCursor}
          openError={openError}
          state={state}
          onRetry={openControl}
        />
      </View>
      {hintOpen && <GestureHint mode={mode} onDismiss={dismissHint} />}
      </View>

      {/* Key bar: the keys a touch keyboard hasn't got, plus sticky modifiers. */}
      <View style={styles.keyBar}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.keyRow}>
          <ModKey label="Ctrl" a11y="Control" on={mods.has('ctrl')} onPress={() => toggleMod('ctrl')} />
          <ModKey label="Alt" a11y="Alt" on={mods.has('alt')} onPress={() => toggleMod('alt')} />
          <ModKey label="Shift" a11y="Shift" on={mods.has('shift')} onPress={() => toggleMod('shift')} />
          <ModKey
            label={metaKey === 'meta' ? 'Cmd' : 'Win'}
            a11y={metaKey === 'meta' ? 'Command' : 'Windows'}
            on={mods.has('meta')}
            onPress={() => toggleMod('meta')}
          />
          <Sep />
          <Key icon="arrow-up" a11y="Up arrow" onPress={() => pressKey('up')} />
          <Key icon="arrow-down" a11y="Down arrow" onPress={() => pressKey('down')} />
          <Key icon="arrow-back" a11y="Left arrow" onPress={() => pressKey('left')} />
          <Key icon="arrow-forward" a11y="Right arrow" onPress={() => pressKey('right')} />
          <Sep />
          <Key label="Esc" a11y="Escape" onPress={() => pressKey('escape')} />
          <Key label="Tab" a11y="Tab" onPress={() => pressKey('tab')} />
          <Key label="↵" a11y="Enter" onPress={() => pressKey('enter')} />
          <Key label="⌫" a11y="Backspace" onPress={() => pressKey('backspace')} />
          <Key label="Space" a11y="Space" wide onPress={() => pressKey('space')} />
        </ScrollView>
      </View>

      {/* Action bar: pointer-mode switch, double-click, and the typing toggle. */}
      <View style={styles.actions}>
        <Pressable
          style={({ pressed }) => [styles.action, styles.modeBtn, pressed && styles.keyPressed]}
          onPress={() => { syncLocalCursor(); setMode((m) => (m === 'touch' ? 'trackpad' : 'touch')); }}
          accessibilityRole="button"
          accessibilityLabel={mode === 'touch'
            ? 'Pointer mode: touch. Switch to trackpad mode'
            : 'Pointer mode: trackpad. Switch to touch mode'}
        >
          {mode === 'touch'
            ? <Pointer size={18} color={color.text} />
            : <Mouse size={18} color={color.text} />}
        </Pressable>
        <Pressable
          style={({ pressed }) => [
            styles.action, styles.modeBtn, sound && styles.actionOn, pressed && styles.keyPressed,
          ]}
          onPress={() => { setAudioWarn(null); setSound((v) => !v); }}
          accessibilityRole="switch"
          accessibilityLabel="Desktop sound"
          accessibilityState={{ checked: sound }}
        >
          {sound
            ? <Volume2 size={18} color={color.accent} />
            : <VolumeX size={18} color={color.text} />}
        </Pressable>
        <Pressable
          style={({ pressed }) => [styles.action, styles.modeBtn, hintOpen && styles.actionOn, pressed && styles.keyPressed]}
          onPress={() => setHintOpen((open) => !open)}
          accessibilityRole="button"
          accessibilityLabel="Gesture help"
        >
          <Ionicons name="help-circle-outline" size={19} color={hintOpen ? color.accent : color.text} />
        </Pressable>
        <Action icon="repeat" label="Double-click" onPress={doubleClick} />
        <Action
          icon="keypad"
          label={typing ? 'Typing' : 'Type'}
          active={typing}
          onPress={() => { if (typing) keyInput.current?.blur(); else keyInput.current?.focus(); }}
        />
      </View>

      {/* Invisible 1px player for the streamed system audio; mounted only while
          sound is on so each listen starts with a fresh MediaSource. */}
      {sound ? (
        <WebView
          ref={audioView}
          source={AUDIO_SOURCE}
          style={styles.audioView}
          mediaPlaybackRequiresUserAction={false}
          allowsInlineMediaPlayback
          javaScriptEnabled
          originWhitelist={['*']}
        />
      ) : null}

      {/* Off-screen, not display:none — a hidden input can't hold the keyboard. */}
      <TextInput
        ref={keyInput}
        style={styles.keyCatcher}
        value={typingInput.value}
        onChangeText={typingInput.onChangeText}
        onFocus={() => { typingInput.reset(); setTyping(true); }}
        onBlur={() => setTyping(false)}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        autoComplete="off"
        importantForAutofill="no"
        multiline
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      />
    </View>
  );
}

// Where a frame's pixels sit in full-screen layout space: a region frame is
// drawn at its rect, so the (unchanged) zoom transform magnifies it into
// exactly the visible viewport — at the higher resolution it now carries.
function rectForFrame(f: Frame, view: { w: number; h: number }) {
  if (!view.w || !view.h) return null;
  const { fw, fh } = impliedFull(f);
  const s = Math.min(view.w / fw, view.h / fh);
  const dw = fw * s; const dh = fh * s;
  const ox = (view.w - dw) / 2; const oy = (view.h - dh) / 2;
  const r = f.region ?? { x: 0, y: 0, w: 1, h: 1 };
  return { left: ox + r.x * dw, top: oy + r.y * dh, width: r.w * dw, height: r.h * dh };
}

// Isolated frame canvas: owns the double-buffered frame state so 5 FPS arrivals
// never re-render ScreenHeader, the display bar, the key bar, or the action bar.
const ControlCanvas = React.memo(React.forwardRef<ControlCanvasHandle, {
  view: { w: number; h: number };
  zoom: { scale: number; tx: number; ty: number };
  mode: PointerMode;
  localCursor: Animated.ValueXY;
  openError: string | null;
  state: string;
  onRetry: () => void;
}>(function ControlCanvas({ view, zoom, mode, localCursor, openError, state, onRetry }, ref) {
  const [frame, setFrame] = useState<ReadyFrame | null>(null);
  const [shown, setShown] = useState<ReadyFrame | null>(null);

  useImperativeHandle(ref, () => ({
    push(f: ReadyFrame) { setFrame(f); },
    clear() { setFrame(null); setShown(null); },
    clearShown() { setShown(null); },
  }), []);

  if (!frame) {
    if (openError && state === 'ready') {
      return (
        <ErrorState
          title="Couldn't start the desktop capture"
          message={openError}
          onRetry={onRetry}
        />
      );
    }
    return (
      <View pointerEvents="none" style={styles.empty}>
        {state === 'ready' ? <ActivityIndicator color={color.muted} /> : null}
        <Text style={styles.emptyText}>
          {state === 'ready' ? 'Starting desktop capture…' : 'Waiting for the desktop connection…'}
        </Text>
      </View>
    );
  }

  const frameRect = rectForFrame(frame, view);
  const shownRect = shown && shown !== frame ? rectForFrame(shown, view) : null;

  return (
    <View
      pointerEvents="none"
      style={[
        styles.zoomWrap,
        { transform: [{ translateX: zoom.tx }, { translateY: zoom.ty }, { scale: zoom.scale }] },
      ]}
    >
      {shown && shown !== frame ? (
        // Last fully-decoded frame, kept underneath while the new source
        // decodes — without it the Image goes blank mid-decode and the
        // black frame area flashes through on every screen change.
        <Image
          source={{ uri: shown.uri }}
          style={shownRect ? [styles.frameRegion, shownRect] : styles.frame}
          resizeMode={shownRect ? 'stretch' : 'contain'}
          fadeDuration={0}
        />
      ) : null}
      <Image
        source={{ uri: frame.uri }}
        style={frameRect ? [styles.frameRegion, frameRect] : styles.frame}
        resizeMode={frameRect ? 'stretch' : 'contain'}
        fadeDuration={0}
        onLoad={() => setShown(frame)}
      />
      {mode === 'trackpad' ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.cursor,
            styles.localCursor,
            {
              transform: [
                { translateX: localCursor.x }, { translateY: localCursor.y }, { scale: 1 / (zoom.scale || 1) },
              ],
            },
          ]}
        />
      ) : frame.cursor ? (
        <Cursor cx={frame.cursor.cx} cy={frame.cursor.cy} frame={frame} view={view} zoom={zoom.scale} />
      ) : null}
    </View>
  );
}));

// The desktop's own cursor, painted over the frame at its reported position —
// laid out against the letterboxed image, not the whole frame area.
function Cursor(
  { cx, cy, frame, view, zoom }:
  { cx: number; cy: number; frame: Frame; view: { w: number; h: number }; zoom: number },
) {
  if (!view.w || !view.h) return null;
  const { fw, fh } = impliedFull(frame);
  const scale = Math.min(view.w / fw, view.h / fh);
  const dw = fw * scale; const dh = fh * scale;
  const ox = (view.w - dw) / 2; const oy = (view.h - dh) / 2;
  return (
    <View
      pointerEvents="none"
      style={[
        styles.cursor,
        { left: ox + cx * dw - CURSOR_SIZE / 2, top: oy + cy * dh - CURSOR_SIZE / 2 },
        // The wrapper is zoomed, so counter-scale to keep a constant on-screen
        // size. RN scales about the view's centre, which is the cursor point.
        { transform: [{ scale: 1 / (zoom || 1) }] },
      ]}
    />
  );
}

// What each pointer mode's gestures do. None of them can be seen on the screen,
// so this card is the only way to learn them; the current mode's list comes first.
const GESTURES: Record<PointerMode, { title: string; items: Array<[string, string]> }> = {
  touch: {
    title: 'Touch mode',
    items: [
      ['Tap', 'Click where you touch'],
      ['Drag', 'Move the pointer'],
      ['Long-press', 'Right-click'],
      ['Long-press, then drag', 'Drag (hold the left button)'],
      ['Two fingers', 'Scroll, or pinch to zoom'],
    ],
  },
  trackpad: {
    title: 'Trackpad mode',
    items: [
      ['Drag', 'Move the pointer like a laptop trackpad'],
      ['Tap', 'Click at the pointer'],
      ['Two-finger tap', 'Right-click'],
      ['Long-press, then drag', 'Drag (hold the left button)'],
      ['Two fingers', 'Scroll, or pinch to zoom'],
    ],
  },
};

function GestureHint({ mode, onDismiss }: { mode: PointerMode; onDismiss: () => void }) {
  const order: PointerMode[] = mode === 'touch' ? ['touch', 'trackpad'] : ['trackpad', 'touch'];
  return (
    <View style={styles.hintScrim}>
      <View style={styles.hintCard} accessibilityViewIsModal>
        <ScrollView contentContainerStyle={styles.hintBody}>
          <Text style={styles.hintTitle} accessibilityRole="header">Controlling the desktop</Text>
          {order.map((m) => (
            <View key={m} style={styles.hintSection}>
              <Text style={[styles.hintSectionTitle, m === mode && { color: color.accent }]}>
                {GESTURES[m].title}{m === mode ? ' (current)' : ''}
              </Text>
              {GESTURES[m].items.map(([gesture, effect]) => (
                <View key={gesture} style={styles.hintRow}>
                  <Text style={styles.hintGesture}>{gesture}</Text>
                  <Text style={styles.hintEffect}>{effect}</Text>
                </View>
              ))}
            </View>
          ))}
          <Text style={styles.hintNote}>
            The first button below switches between the two modes. Type opens the keyboard;
            the key bar has the keys it lacks, and Ctrl/Alt/Shift stay held for the next key.
          </Text>
        </ScrollView>
        <Pressable
          style={({ pressed }) => [styles.hintButton, pressed && { opacity: 0.85 }]}
          onPress={onDismiss}
          accessibilityRole="button"
        >
          <Text style={styles.hintButtonText}>Got it</Text>
        </Pressable>
      </View>
    </View>
  );
}

function Key(
  { icon, label, a11y, wide, onPress }:
  {
    icon?: keyof typeof Ionicons.glyphMap; label?: string; a11y: string;
    wide?: boolean; onPress: () => void;
  },
) {
  return (
    <Pressable
      style={({ pressed }) => [styles.key, wide && styles.keyWide, pressed && styles.keyPressed]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={a11y}
    >
      {icon ? <Ionicons name={icon} size={18} color={color.text} />
        : <Text style={styles.keyLabel}>{label}</Text>}
    </Pressable>
  );
}

function ModKey(
  { label, a11y, on, onPress }:
  { label: string; a11y: string; on: boolean; onPress: () => void },
) {
  return (
    <Pressable
      style={[styles.key, styles.modKey, on && styles.modKeyOn]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={on ? `${a11y}, held for the next key. Tap again to press it alone` : `Hold ${a11y} for the next key`}
      accessibilityState={{ selected: on }}
    >
      <Text style={[styles.keyLabel, on && styles.modKeyOnText]}>{label}</Text>
    </Pressable>
  );
}

const Sep = () => <View style={styles.sep} />;

function Action(
  { icon, label, active, onPress }:
  { icon: keyof typeof Ionicons.glyphMap; label: string; active?: boolean; onPress: () => void },
) {
  return (
    <Pressable
      style={({ pressed }) => [styles.action, active && styles.actionOn, pressed && styles.keyPressed]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: !!active }}
    >
      <Ionicons name={icon} size={16} color={active ? color.accent : color.text} />
      <Text style={[styles.actionLabel, active && { color: color.accent }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: color.bg },
  displayBar: {
    paddingVertical: 6, backgroundColor: color.surface, borderBottomWidth: 1, borderBottomColor: color.border,
  },
  displayRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12 },
  displayChip: {
    flexDirection: 'row', alignItems: 'center', gap: 5, height: 30, paddingHorizontal: 10,
    borderRadius: radius.sm, backgroundColor: color.raised, borderWidth: 1, borderColor: color.border,
  },
  displayChipOn: { backgroundColor: color.accentDim, borderColor: color.accent },
  displayChipText: { color: color.muted, fontSize: font.size.sm, fontWeight: '600' },
  displayChipTextOn: { color: '#fff' },
  warn: {
    marginHorizontal: 12, marginTop: 8, marginBottom: 8, padding: 10, gap: 6,
    backgroundColor: color.surface, borderRadius: radius.md,
    borderWidth: 1, borderColor: color.yellow,
  },
  warnText: { color: color.yellow, fontSize: font.size.sm },
  frameWrap: { flex: 1 },
  frameArea: { flex: 1, backgroundColor: '#000', overflow: 'hidden' },
  hintScrim: {
    ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(1,4,9,0.6)',
    alignItems: 'center', justifyContent: 'center', padding: 16,
  },
  hintCard: {
    width: '100%', maxWidth: 420, maxHeight: '100%',
    backgroundColor: color.surface, borderRadius: radius.card,
    borderWidth: StyleSheet.hairlineWidth, borderColor: color.border, overflow: 'hidden', ...shadow.menu,
  },
  hintBody: { padding: 16, gap: 12 },
  hintTitle: { color: color.text, fontSize: 17, fontWeight: '700' },
  hintSection: { gap: 6 },
  hintSectionTitle: { color: color.muted, fontSize: 12, fontWeight: '700', letterSpacing: 0.4 },
  hintRow: { flexDirection: 'row', gap: 10 },
  hintGesture: { width: 130, color: color.text, fontSize: font.size.sm, fontWeight: '600' },
  hintEffect: { flex: 1, color: color.muted, fontSize: font.size.sm },
  hintNote: { color: color.faint, fontSize: 12, lineHeight: 17 },
  hintButton: {
    margin: 16, marginTop: 0, minHeight: 44, borderRadius: radius.md,
    alignItems: 'center', justifyContent: 'center', backgroundColor: color.accentDim,
  },
  hintButtonText: { color: '#fff', fontSize: font.size.sm, fontWeight: '700' },
  zoomWrap: { flex: 1 },
  frame: { flex: 1 },
  frameRegion: { position: 'absolute' },
  cursor: {
    position: 'absolute', width: CURSOR_SIZE, height: CURSOR_SIZE, borderRadius: CURSOR_SIZE / 2,
    backgroundColor: color.accent, borderWidth: 1.5, borderColor: '#fff', opacity: 0.85,
  },
  localCursor: { left: 0, top: 0 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10 },
  emptyText: { color: color.muted, fontSize: font.size.sm },
  keyBar: { paddingVertical: 8, backgroundColor: color.surface, borderTopWidth: 1, borderTopColor: color.border },
  keyRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12 },
  key: {
    minWidth: 38, height: 38, paddingHorizontal: 10, borderRadius: radius.sm,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: color.raised, borderWidth: 1, borderColor: color.border,
  },
  keyWide: { minWidth: 80 },
  keyPressed: { backgroundColor: color.raisedHi },
  keyLabel: { color: color.text, fontSize: font.size.sm, fontWeight: '600' },
  modKey: { minWidth: 44 },
  modKeyOn: { backgroundColor: color.accentDim, borderColor: color.accent },
  modKeyOnText: { color: '#fff' },
  sep: { width: 1, height: 24, backgroundColor: color.border, marginHorizontal: 2 },
  actions: {
    flexDirection: 'row', gap: 8, paddingHorizontal: 12, paddingTop: 8, paddingBottom: space.md,
    backgroundColor: color.surface,
  },
  action: {
    flex: 1, flexDirection: 'row', gap: 6, height: 38, borderRadius: radius.sm,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: color.raised, borderWidth: 1, borderColor: color.border,
  },
  actionOn: { borderColor: color.accent },
  modeBtn: { flex: 0, minWidth: 46, paddingHorizontal: 0 },
  audioView: { position: 'absolute', left: -10, top: -10, width: 1, height: 1, opacity: 0 },
  actionLabel: { color: color.text, fontSize: font.size.sm, fontWeight: '600' },
  keyCatcher: { position: 'absolute', left: -1000, top: -1000, width: 50, height: 30 },
});
