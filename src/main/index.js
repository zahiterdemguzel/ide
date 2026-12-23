const { app, BrowserWindow, Menu } = require('electron');
// Windows ties a toast notification's click activation to the AppUserModelID of
// the process that posted it. Without this, Windows has no reliable way to route
// a notification click back to this (especially unpackaged/dev) process, so
// Notification's 'click' handler (src/main/window.js) silently never fires. Must
// be set before any Notification is constructed — doing it up front is simplest.
// Matches the installed app's identity (package.json build.appId).
if (process.platform === 'win32') app.setAppUserModelId('com.claude.session-editor');
// Redirect userData to a per-instance profile dir before any subsystem reads a
// path from it (repo.js derives its config path on load). Must come first.
require('./instance');
// Before anything spawns: a Dock/Finder launch lacks the user's PATH (see shell-path.js).
require('./shell-path').adoptLoginShellPath();
const { createWindow } = require('./window');
const { installCadcraftProtocol } = require('./cadcraft-protocol');
const { startHookServer, stopHookServer } = require('./hook-server');
const { killAllSessions, persistSessions } = require('./sessions');
const { killAllConsoles } = require('./consoles');
const { cleanupGitTemps } = require('./git');
const { installCrashLogging } = require('./crashlog');
const { installQuitGuard } = require('./quit-guard');
const { restrictBrowserPermissions } = require('./browser-permissions');

// Requiring each subsystem registers its ipcMain handlers as a load side-effect.
require('./repo');
require('./project-settings'); // per-project flags (worktree mode) main reads at session creation
require('./git');
require('./sessions');
require('./chat'); // the chat view of a session (transcript, prompts, attachments)
require('./seen-images'); // history of images the model saw, for the phone
require('./chat-links'); // which file paths in a session's chat the phone can open
require('./session-commit');
require('./worktrees'); // per-session git worktrees (create/seed/list/remove)
require('./session-merge'); // a worktree session's Merge button
require('./explorer');
require('./cad');
require('./db');
require('./diagram'); // project structure diagrams (lazy — the worker spawns on first open)
require('./change-story'); // animated per-session change replay (uses the diagram worker)
require('./run-configs');
require('./agents');
require('./quick-prompts');
require('./debug'); // the DAP debugger (adapters spawn only when a debug session starts)
require('./lsp'); // language servers for the editor (each spawns when a file of its language opens)
require('./runners');
require('./consoles');
require('./onboarding-store');
require('./settings-store'); // the renderer's localStorage, mirrored to a file write by write
require('./remote');
require('./ollama'); // embedded Ollama engine + custom-models IPC (lazy — nothing starts here)
require('./stt'); // voice input: Whisper recognizer + VAD (loaded on demand)
require('./ai-assist'); // editor AI: ghost-text completions + Cmd/Ctrl+K inline edits

// Log every crash (uncaught exception, unhandled rejection, renderer/child-process
// death) to a file under crashlogs/ — without exiting, so the app stays usable.
installCrashLogging();

// Cmd/Ctrl+W never closes the IDE; Cmd+Q must be pressed twice (see quit-guard.js).
// Before the window exists so its webContents and 'close' get hooked.
installQuitGuard();

// Windows: Chromium's GPU shader disk cache repeatedly fails to initialize
// ("Gpu Cache Creation failed", "Unable to move the cache: Access is denied")
// when the per-instance userData cache dir is locked (antivirus scanning the
// freshly created dir, or another instance). We don't need it — skip it entirely.
// The switch MUST be exactly `disable-gpu-shader-disk-cache`: Chromium silently
// ignores unknown switches, and the old `disable-gpu-disk-cache` is not a real
// switch — it was a no-op, so the cache stayed on and the errors persisted.
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

// Windows: Chromium runs its network service in a separate child process that
// repeatedly crashes ("Network service crashed, restarting service") when
// third-party software (antivirus, VPN, firewall shims) injects DLLs into it.
// Merely unsandboxing it (disable-features=NetworkServiceSandbox) is not enough
// — the separate process is still a target for injection and keeps dying.
// Running the network service IN the main process removes the separate child
// entirely, so there is nothing to crash and restart. This only affects
// Chromium (renderer) networking; the Node ws server in main (remote access)
// and outbound https calls are unaffected, so there is no security trade-off.
app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess');

// macOS: the CoreAnimation overlay path logs a stream of
// "ProduceOverlay: ... non-existent mailbox" / "Invalid mailbox" errors every
// time a surface is recreated (window resize, display change, hide/show),
// because the buffer queue outlives the shared image it points at. The frames
// fall back to normal compositing, so the only cost is log noise — but it
// buries real errors, so turn the overlay path off there.
// One appendSwitch per feature name is not possible: a second
// `disable-features` call replaces the first, so the values share one string.
const disabledFeatures = ['NetworkServiceSandbox'];
if (process.platform === 'darwin') disabledFeatures.push('MacUseOverlayCompositing');
app.commandLine.appendSwitch('disable-features', disabledFeatures.join(','));

// Hardware acceleration stays ON. The remote browser's offscreen window
// (src/main/remote-browser.js) runs in Electron's GPU-accelerated OSR mode,
// which still delivers CPU-side NativeImage frames in the `paint` event (the
// GPU frame is read back internally) — app.disableHardwareAcceleration() is
// only required for the *software output device* OSR mode, not for OSR per se.
// Verified on this machine (Electron 31/Windows): visible window + offscreen
// window together, HW accel on, paints and toJPEG() work, no GPU-process crash.
// (An earlier crash blamed on this pairing was actually device-metrics
// emulation on an offscreen window — see remote-browser.js.)
// Startup marker so a running build can be confirmed to include this state.
console.log('[gpu] hardware acceleration on; remote-browser uses GPU-accelerated OSR');

// Offload web-content rasterization to the GPU and skip the CPU copy of tiles
// (zero-copy) for smoother panel scrolling / terminal compositing. Deliberately
// moderate: we do NOT pass ignore-gpu-blocklist — a blocklisted GPU/driver
// falls back to software rendering (and the remote browser keeps working there;
// software OSR paints were verified too).
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');

// No single-instance lock: each instance runs on its own per-instance profile
// dir (see ./instance), so multiple windows can run side by side without
// fighting over the disk cache.

app.whenReady().then(() => {
  installCadcraftProtocol();
  restrictBrowserPermissions('persist:browser');
  Menu.setApplicationMenu(null); // no native File/Edit/View menu — the in-app run toolbar replaces it
  startHookServer();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

// Snapshot sessions before tearing down the PTYs (killing a live PTY fires its
// onExit, which deletes the entry from the map — so persist must run first).
app.on('window-all-closed', () => {
  persistSessions();
  killAllSessions();
  killAllConsoles();
  releaseNativeRuntimes();
  if (process.platform !== 'darwin') app.quit();
});

// macOS keeps the app alive after the window closes; persist on the real quit too
// so an active session that was never archived still survives the next launch.
app.on('before-quit', () => persistSessions());

// Teardown waits for 'will-quit': 'before-quit' fires before the windows close, so
// the unsaved-changes prompt can still cancel the quit, and an app that keeps
// running needs its hook server and proxies. Nothing can cancel once this fires.
app.on('will-quit', () => {
  persistSessions();
  killAllConsoles();
  stopHookServer();
  cleanupGitTemps();
  releaseNativeRuntimes();
});

// Release every subsystem that holds native resources or model weights in RAM: the
// local-model engine (and its translation proxy) and the voice recognizer. Each is
// lazy-required so a launch that never touched one pays nothing, and each is a no-op
// when it was never started.
function releaseNativeRuntimes() {
  try { require('./ollama').stopOllama(); } catch { /* never started */ }
  try { require('./ollama-proxy').stopProxyServer(); } catch { /* never started */ }
  // The voice recognizer holds its weights in RAM once armed — drop them too.
  try { require('./stt').stopStt(); } catch { /* never armed */ }
  // Debug adapters are child processes; don't leave them orphaned.
  try { require('./debug').stopAllDebugSessions(); } catch { /* none running */ }
  try { require('./lsp').stopAllLanguageServers(); } catch { /* none running */ }
  // Worker threads and auxiliary HTTP servers.
  try { require('./db').stopDbWorker(); } catch { /* never started */ }
  try { require('./diagram').stopDiagramWorker(); } catch { /* never started */ }
  try { require('./account-proxy').stopAccountProxy(); } catch { /* never started */ }
  try { require('./apk-server').stopApkServer(); } catch { /* never started */ }
}
