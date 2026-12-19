// Velo's large form: a WebView2 window running the web media player
// (player/). The compact pill opens it, hides while it is on screen,
// shows again when it is minimized, and drives its video through the bridge.
#define NOMINMAX
#include "player.h"
#include <windows.h>
#include <windowsx.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <dwmapi.h>
#include <wrl.h>
#include <wrl/client.h>
#include <WebView2.h>
#include <WebView2EnvironmentOptions.h>
#include <winrt/Windows.Data.Json.h>
#include <algorithm>
#include <climits>
#include <cmath>
#include <mutex>
#include <string>

using Microsoft::WRL::ComPtr;

namespace {

HINSTANCE inst = nullptr;
HWND wnd = nullptr;
bool starting = false;
bool ready = false;
bool failed = false;
bool closing = false;
bool fullscreen = false;
bool devtools = false;
bool maxOnShow = false;
LONG_PTR savedStyle = 0;
WINDOWPLACEMENT savedPlace{sizeof(WINDOWPLACEMENT)};
std::wstring iniFile;
std::wstring playerDir;
HWND errorWnd = nullptr;

HMODULE loader = nullptr;
using CreateEnvFn = HRESULT(STDAPICALLTYPE*)(PCWSTR, PCWSTR, ICoreWebView2EnvironmentOptions*, ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler*);
CreateEnvFn createEnv = nullptr;

ComPtr<ICoreWebView2Environment> environment;
ComPtr<ICoreWebView2Controller> controller;
ComPtr<ICoreWebView2> webview;

std::mutex snapMu;
PlaybackSnapshot snap;

bool ru() { return PRIMARYLANGID(GetUserDefaultUILanguage()) == LANG_RUSSIAN; }
const wchar_t* say(const wchar_t* en, const wchar_t* r) { return ru() ? r : en; }

double mono() {
    static const double freq = [] {
        LARGE_INTEGER f;
        QueryPerformanceFrequency(&f);
        return double(f.QuadPart);
    }();
    LARGE_INTEGER t;
    QueryPerformanceCounter(&t);
    return double(t.QuadPart) / freq;
}

bool exists(const std::wstring& p) { return !p.empty() && GetFileAttributesW(p.c_str()) != INVALID_FILE_ATTRIBUTES; }

std::wstring exeDir() {
    wchar_t p[MAX_PATH]{};
    GetModuleFileNameW(nullptr, p, MAX_PATH);
    PathRemoveFileSpecW(p);
    return p;
}

std::wstring fullPath(const std::wstring& p) {
    wchar_t out[MAX_PATH * 2]{};
    if (!GetFullPathNameW(p.c_str(), MAX_PATH * 2, out, nullptr)) return p;
    return out;
}

std::wstring findPlayerDir() {
    std::wstring exe = exeDir();
    const std::wstring candidates[] = {exe + L"\\player", exe + L"\\..\\player"};
    for (const auto& c : candidates)
        if (exists(c + L"\\index.html")) return fullPath(c);
    wchar_t cwd[MAX_PATH]{};
    GetCurrentDirectoryW(MAX_PATH, cwd);
    if (exists(std::wstring(cwd) + L"\\player\\index.html")) return fullPath(std::wstring(cwd) + L"\\player");
    return L"";
}

std::wstring dataDir() {
    std::wstring root;
    PWSTR local = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_CREATE, nullptr, &local)) && local) {
        root = local;
        CoTaskMemFree(local);
    } else {
        root = exeDir();
    }
    return root + L"\\Velo\\WebView2";
}

std::wstring fileUrl(const std::wstring& path) {
    std::wstring p = path;
    for (auto& c : p) {
        if (c == L'\\') c = L'/';
    }
    std::wstring out = L"file:///";
    for (wchar_t c : p) {
        if (c == L'%') out += L"%25";
        else if (c == L' ') out += L"%20";
        else if (c == L'#') out += L"%23";
        else out += c;
    }
    return out;
}

void resizeBounds() {
    if (!controller || !wnd) return;
    RECT rc{};
    if (!GetClientRect(wnd, &rc)) return;
    if (rc.right - rc.left <= 0 || rc.bottom - rc.top <= 0) return;
    controller->put_Bounds(rc);
}

void savePlacement() {
    if (!wnd || iniFile.empty() || fullscreen || !IsWindowVisible(wnd) || IsIconic(wnd)) return;
    WINDOWPLACEMENT wp{sizeof(WINDOWPLACEMENT)};
    if (!GetWindowPlacement(wnd, &wp)) return;
    const RECT& r = wp.rcNormalPosition;
    auto write = [&](const wchar_t* key, int v) {
        WritePrivateProfileStringW(L"player", key, std::to_wstring(v).c_str(), iniFile.c_str());
    };
    write(L"x", r.left);
    write(L"y", r.top);
    write(L"w", r.right - r.left);
    write(L"h", r.bottom - r.top);
    WritePrivateProfileStringW(L"player", L"max", wp.showCmd == SW_SHOWMAXIMIZED ? L"1" : L"0", iniFile.c_str());
}

void createWindow() {
    RECT work{};
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
    const int waW = std::max<int>(320, work.right - work.left), waH = std::max<int>(240, work.bottom - work.top);
    int w = GetPrivateProfileIntW(L"player", L"w", 0, iniFile.c_str());
    int h = GetPrivateProfileIntW(L"player", L"h", 0, iniFile.c_str());
    int x = GetPrivateProfileIntW(L"player", L"x", INT_MIN, iniFile.c_str());
    int y = GetPrivateProfileIntW(L"player", L"y", INT_MIN, iniFile.c_str());
    maxOnShow = GetPrivateProfileIntW(L"player", L"max", 0, iniFile.c_str()) != 0;
    if (w < 560 || h < 340) {
        w = std::clamp(int(waW * 0.72), 720, 1360);
        h = std::clamp(int(w * 0.625), 450, std::max(450, int(waH * 0.88)));
        if (h > waH) h = waH;
    }
    auto center = [&] {
        x = work.left + (waW - w) / 2;
        y = work.top + (std::max)(0, (waH - h) / 2);
    };
    if (x == INT_MIN || y == INT_MIN) {
        center();
    } else {
        RECT probe{x, y, x + w, y + h};
        if (!MonitorFromRect(&probe, MONITOR_DEFAULTTONULL)) center();
    }
    wnd = CreateWindowExW(0, L"VeloPlayer", say(L"Velo \u2014 Player", L"Velo \u2014 \u041f\u043b\u0435\u0435\u0440"),
                          WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN, x, y, w, h, nullptr, nullptr, inst, nullptr);
    if (!wnd) return;
    BOOL dark = TRUE;
    DwmSetWindowAttribute(wnd, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, &dark, sizeof dark);
    COLORREF cap = RGB(5, 6, 10), txt = RGB(255, 255, 255), border = RGB(34, 37, 48);
    DwmSetWindowAttribute(wnd, 35 /* DWMWA_CAPTION_COLOR */, &cap, sizeof cap);
    DwmSetWindowAttribute(wnd, 36 /* DWMWA_TEXT_COLOR */, &txt, sizeof txt);
    DwmSetWindowAttribute(wnd, 34 /* DWMWA_BORDER_COLOR */, &border, sizeof border);
}

// ---- parsing the page's messages ---------------------------------------

std::wstring jstr(const winrt::Windows::Data::Json::JsonObject& o, const wchar_t* key, const wchar_t* def) {
    try {
        auto h = o.GetNamedString(key);
        return std::wstring(h.c_str(), h.size());
    } catch (...) {
        return def;
    }
}
double jnum(const winrt::Windows::Data::Json::JsonObject& o, const wchar_t* key, double def) {
    try { return o.GetNamedNumber(key); } catch (...) { return def; }
}
bool jbool(const winrt::Windows::Data::Json::JsonObject& o, const wchar_t* key, bool def) {
    try { return o.GetNamedBoolean(key); } catch (...) { return def; }
}

void handleMessage(const wchar_t* raw) {
    using namespace winrt::Windows::Data;
    try {
        auto obj = Json::JsonObject::Parse(raw);
        std::wstring type = jstr(obj, L"type", L"");
        if (type == L"state") {
            PlaybackSnapshot ps;
            ps.title = jstr(obj, L"title", L"Video");
            ps.playing = jbool(obj, L"playing", false);
            ps.muted = jbool(obj, L"muted", false);
            ps.pos = jnum(obj, L"pos", 0.0);
            ps.dur = jnum(obj, L"dur", 0.0);
            ps.hasMedia = jbool(obj, L"hasMedia", false);
            ps.ready = true;
            ps.fullscreen = fullscreen;
            ps.thumbnail = jstr(obj, L"thumbnail", L"");
            ps.at = mono();
            {
                std::lock_guard l(snapMu);
                snap = ps;
            }
            ready = true;
            onPlayerStateChanged();
        } else if (type == L"collapse") {
            onPlayerCollapseRequest();
        } else if (type == L"fullscreen") {
            playerSetFullscreen(jbool(obj, L"on", false));
        }
    } catch (...) {
    }
}

struct EnvHandler;
struct CtrlHandler;
struct MsgHandler;
struct NavHandler;
struct PermHandler;
winrt::com_ptr<EnvHandler> envHandler;
winrt::com_ptr<CtrlHandler> ctrlHandler;
winrt::com_ptr<MsgHandler> msgHandler;
winrt::com_ptr<NavHandler> navHandler;
winrt::com_ptr<PermHandler> permHandler;

void failAsync(HRESULT hr) {
    starting = false;
    ready = false;
    failed = true;
    if (closing || !wnd) return;
    // Hide the empty window, let the compact pill return, then tell the user.
    wchar_t msg[512];
    swprintf_s(msg, sizeof(msg) / sizeof(msg[0]),
               say(L"Velo could not start its big player (WebView2 error 0x%08X).\n\nThe Microsoft Edge WebView2 Runtime is needed for the large player.",
                   L"Velo не удалось запустить большой плеер (ошибка WebView2 0x%08X).\n\nДля большого плеера нужен Microsoft Edge WebView2 Runtime."),
               unsigned(hr));
    errorWnd = wnd;
    ShowWindow(wnd, SW_HIDE);
    PostMessageW(wnd, WM_APP + 9, 0, 0);
    onPlayerCollapseRequest();
}

struct EnvHandler : winrt::implements<EnvHandler, ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler> {
    HRESULT __stdcall Invoke(HRESULT hr, ICoreWebView2Environment* e) noexcept override;
};

struct CtrlHandler : winrt::implements<CtrlHandler, ICoreWebView2CreateCoreWebView2ControllerCompletedHandler> {
    HRESULT __stdcall Invoke(HRESULT hr, ICoreWebView2Controller* c) noexcept override;
};

struct MsgHandler : winrt::implements<MsgHandler, ICoreWebView2WebMessageReceivedEventHandler> {
    HRESULT __stdcall Invoke(ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) noexcept override {
        if (!args) return S_OK;
        LPWSTR raw = nullptr;
        if (SUCCEEDED(args->get_WebMessageAsJson(&raw)) && raw) {
            handleMessage(raw);
            CoTaskMemFree(raw);
        }
        return S_OK;
    }
};

struct NavHandler : winrt::implements<NavHandler, ICoreWebView2NavigationCompletedEventHandler> {
    HRESULT __stdcall Invoke(ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs*) noexcept override {
        return S_OK;
    }
};

// The page is local to Velo and only reads the videos the user picks; don't
// show WebView2's "Allow this site to view and copy files?" prompt for it.
struct PermHandler : winrt::implements<PermHandler, ICoreWebView2PermissionRequestedEventHandler> {
    HRESULT __stdcall Invoke(ICoreWebView2*, ICoreWebView2PermissionRequestedEventArgs* args) noexcept override {
        if (!args) return S_OK;
        COREWEBVIEW2_PERMISSION_KIND kind = COREWEBVIEW2_PERMISSION_KIND_UNKNOWN_PERMISSION;
        if (FAILED(args->get_PermissionKind(&kind)) || kind != COREWEBVIEW2_PERMISSION_KIND_FILE_READ_WRITE) return S_OK;
        LPWSTR uri = nullptr;
        if (FAILED(args->get_Uri(&uri)) || !uri) return S_OK;
        const bool ours = wcsncmp(uri, L"https://velo.local/", 19) == 0 || wcsncmp(uri, L"file:///", 8) == 0;
        CoTaskMemFree(uri);
        if (!ours) return S_OK;
        args->put_State(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
        ComPtr<ICoreWebView2PermissionRequestedEventArgs2> args2;
        if (SUCCEEDED(args->QueryInterface(IID_PPV_ARGS(&args2))) && args2) args2->put_Handled(TRUE);
        return S_OK;
    }
};

HRESULT __stdcall EnvHandler::Invoke(HRESULT hr, ICoreWebView2Environment* e) noexcept {
    if (closing || !wnd) return S_OK;
    if (FAILED(hr) || !e) {
        failAsync(FAILED(hr) ? hr : E_FAIL);
        return S_OK;
    }
    environment = e;
    ctrlHandler = winrt::make_self<CtrlHandler>();
    HRESULT r = environment->CreateCoreWebView2Controller(wnd, ctrlHandler.get());
    if (FAILED(r)) failAsync(r);
    return S_OK;
}

HRESULT __stdcall CtrlHandler::Invoke(HRESULT hr, ICoreWebView2Controller* c) noexcept {
    starting = false;
    if (closing || !wnd) {
        if (c) c->Close();
        return S_OK;
    }
    if (FAILED(hr) || !c) {
        failAsync(FAILED(hr) ? hr : E_FAIL);
        return S_OK;
    }
    controller = c;
    controller->get_CoreWebView2(&webview);
    if (!webview) {
        failAsync(E_FAIL);
        return S_OK;
    }
    ComPtr<ICoreWebView2Settings> settings;
    if (SUCCEEDED(webview->get_Settings(&settings)) && settings) {
        settings->put_IsStatusBarEnabled(FALSE);
        settings->put_AreDefaultContextMenusEnabled(FALSE);
        settings->put_AreDevToolsEnabled(devtools ? TRUE : FALSE);
        settings->put_IsZoomControlEnabled(FALSE);
        ComPtr<ICoreWebView2Settings3> s3;
        if (SUCCEEDED(settings.As(&s3))) s3->put_AreBrowserAcceleratorKeysEnabled(FALSE);
    }
    EventRegistrationToken tok{};
    msgHandler = winrt::make_self<MsgHandler>();
    webview->add_WebMessageReceived(msgHandler.get(), &tok);
    navHandler = winrt::make_self<NavHandler>();
    webview->add_NavigationCompleted(navHandler.get(), &tok);
    permHandler = winrt::make_self<PermHandler>();
    webview->add_PermissionRequested(permHandler.get(), &tok);

    resizeBounds();
    controller->put_IsVisible(TRUE);

    std::wstring url;
    ComPtr<ICoreWebView2_3> w3;
    if (SUCCEEDED(webview.As(&w3))) {
        if (SUCCEEDED(w3->SetVirtualHostNameToFolderMapping(L"velo.local", playerDir.c_str(), COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW)))
            url = L"https://velo.local/index.html?host=1";
    }
    if (url.empty()) url = fileUrl(playerDir + L"\\index.html") + L"?host=1";
    webview->Navigate(url.c_str());
    // The first creation can finish after the window got its focus, so hand focus to the page now.
    controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
    return S_OK;
}

bool ensureLoader() {
    if (loader) return createEnv != nullptr;
    std::wstring local = exeDir() + L"\\WebView2Loader.dll";
    if (exists(local)) loader = LoadLibraryW(local.c_str());
    if (!loader) loader = LoadLibraryW(L"WebView2Loader.dll");
    if (!loader) return false;
    createEnv = reinterpret_cast<CreateEnvFn>(reinterpret_cast<void*>(GetProcAddress(loader, "CreateCoreWebView2EnvironmentWithOptions")));
    return createEnv != nullptr;
}

void showError(const wchar_t* text, HWND owner) {
    MessageBoxW(owner, text, say(L"Velo \u2014 Player", L"Velo \u2014 \u041f\u043b\u0435\u0435\u0440"), MB_ICONERROR | MB_OK);
}

bool startWebView() {
    playerDir = findPlayerDir();
    if (playerDir.empty()) {
        showError(say(L"The player files were not found next to Velo.exe.\n\nKeep the \"player\" folder beside the app.", L"Файлы плеера не найдены рядом с Velo.exe.\n\nДержите папку \"player\" рядом с программой."), wnd);
        return false;
    }
    if (!ensureLoader()) {
        showError(say(L"The player needs the Microsoft Edge WebView2 Runtime, which was not found.\n\nInstall the WebView2 Runtime from Microsoft and try again.", L"Для плеера нужен Microsoft Edge WebView2 Runtime, но он не найден.\n\nУстановите WebView2 Runtime от Microsoft и попробуйте снова."), wnd);
        return false;
    }
    std::wstring data = dataDir();
    SHCreateDirectoryExW(nullptr, data.c_str(), nullptr);
    auto opts = Microsoft::WRL::Make<CoreWebView2EnvironmentOptions>();
    if (!opts) return false;
    std::wstring args = L"--autoplay-policy=no-user-gesture-required --disable-features=CalculateNativeWinOcclusion --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";
    wchar_t flag[16]{};
    if (GetEnvironmentVariableW(L"VELO_DEVTOOLS", flag, 16) > 0) {
        devtools = true;
        args += L" --remote-debugging-port=9333";
    }
    opts->put_AdditionalBrowserArguments(args.c_str());
    starting = true;
    failed = false;
    ready = false;
    envHandler = winrt::make_self<EnvHandler>();
    HRESULT hr = createEnv(nullptr, data.c_str(), opts.Get(), envHandler.get());
    if (FAILED(hr)) {
        starting = false;
        wchar_t msg[256];
        swprintf_s(msg, L"WebView2 could not be created (0x%08X).", unsigned(hr));
        showError(msg, wnd);
        return false;
    }
    return true;
}

LRESULT CALLBACK playerProc(HWND h, UINT m, WPARAM w, LPARAM l) {
    switch (m) {
    case WM_SIZE:
        if (w != SIZE_MINIMIZED) resizeBounds();
        return 0;
    case WM_GETMINMAXINFO: {
        auto* mm = reinterpret_cast<MINMAXINFO*>(l);
        UINT dpi = GetDpiForWindow(h);
        mm->ptMinTrackSize.x = MulDiv(680, int(dpi), 96);
        mm->ptMinTrackSize.y = MulDiv(420, int(dpi), 96);
        return 0;
    }
    case WM_DPICHANGED: {
        auto* r = reinterpret_cast<RECT*>(l);
        SetWindowPos(h, nullptr, r->left, r->top, r->right - r->left, r->bottom - r->top, SWP_NOZORDER | SWP_NOACTIVATE);
        return 0;
    }
    case WM_EXITSIZEMOVE:
        savePlacement();
        return 0;
    case WM_SETFOCUS:
        if (controller) controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        return 0;
    case WM_CLOSE:
        if (!closing) onPlayerCollapseRequest(); // closing the big window folds it back into the pill
        return 0;
    case WM_APP + 9: {
        HWND e = errorWnd;
        errorWnd = nullptr;
        showError(say(L"The big player could not be started (WebView2 failed).\n\nCheck that the Microsoft Edge WebView2 Runtime is installed.", L"Большой плеер не смог запуститься (сбой WebView2).\n\nПроверьте, установлен ли Microsoft Edge WebView2 Runtime."), e);
        return 0;
    }
    case WM_NCDESTROY:
        if (wnd == h) wnd = nullptr;
        return DefWindowProcW(h, m, w, l);
    }
    return DefWindowProcW(h, m, w, l);
}

} // namespace

// ---- the interface pill.cpp uses ----------------------------------------

void playerInit(HINSTANCE hi) {
    inst = hi;
    wchar_t ini[MAX_PATH]{};
    GetModuleFileNameW(nullptr, ini, MAX_PATH);
    PathRenameExtensionW(ini, L".ini");
    iniFile = ini;
    static HBRUSH bg = CreateSolidBrush(RGB(5, 6, 10));
    WNDCLASSEXW wc{sizeof wc};
    wc.lpfnWndProc = playerProc;
    wc.hInstance = hi;
    wc.lpszClassName = L"VeloPlayer";
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hIcon = LoadIconW(hi, MAKEINTRESOURCEW(1));
    wc.hIconSm = LoadIconW(hi, MAKEINTRESOURCEW(1));
    wc.hbrBackground = bg;
    RegisterClassExW(&wc);
}

bool playerCreated() { return wnd != nullptr; }
HWND playerHwnd() { return wnd; }
bool playerExpanded() { return wnd && IsWindowVisible(wnd) && !IsIconic(wnd); }
bool playerFullscreen() { return fullscreen; }

bool playerOpen() {
    if (!wnd) {
        createWindow();
        if (!wnd) return false;
        ShowWindow(wnd, maxOnShow ? SW_SHOWMAXIMIZED : SW_SHOWNORMAL);
        UpdateWindow(wnd);
        if (!startWebView()) {
            HWND w = wnd;
            wnd = nullptr;
            DestroyWindow(w);
            return false;
        }
    } else {
        if (!controller && !starting) {
            if (!startWebView()) return false;
        }
        if (IsIconic(wnd)) ShowWindow(wnd, SW_RESTORE);
        else {
            ShowWindow(wnd, SW_SHOW);
            SetForegroundWindow(wnd);
        }
    }
    if (controller) controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
    return true;
}

void playerCollapse() {
    if (!wnd) return;
    if (fullscreen) playerSetFullscreen(false);
    if (IsWindowVisible(wnd) && !IsIconic(wnd)) {
        savePlacement();
        ShowWindow(wnd, SW_MINIMIZE);
    }
}

void playerShutdown() {
    closing = true;
    if (controller) {
        savePlacement();
        controller->Close();
    }
    webview.Reset();
    controller.Reset();
    environment.Reset();
    msgHandler = nullptr;
    navHandler = nullptr;
    permHandler = nullptr;
    ctrlHandler = nullptr;
    envHandler = nullptr;
    if (wnd) {
        HWND w = wnd;
        wnd = nullptr;
        DestroyWindow(w);
    }
    if (loader) {
        FreeLibrary(loader);
        loader = nullptr;
        createEnv = nullptr;
    }
}

void playerSetFullscreen(bool on) {
    if (!wnd || on == fullscreen) return;
    if (on) {
        savePlacement();
        savedPlace = {sizeof(WINDOWPLACEMENT)};
        GetWindowPlacement(wnd, &savedPlace);
        savedStyle = GetWindowLongPtrW(wnd, GWL_STYLE);
        HMONITOR mon = MonitorFromWindow(wnd, MONITOR_DEFAULTTONEAREST);
        MONITORINFO mi{sizeof mi};
        GetMonitorInfoW(mon, &mi);
        SetWindowLongPtrW(wnd, GWL_STYLE, (savedStyle & ~LONG_PTR(WS_OVERLAPPEDWINDOW)) | LONG_PTR(WS_POPUP) | LONG_PTR(WS_VISIBLE));
        SetWindowPos(wnd, HWND_TOP, mi.rcMonitor.left, mi.rcMonitor.top, mi.rcMonitor.right - mi.rcMonitor.left, mi.rcMonitor.bottom - mi.rcMonitor.top,
                     SWP_FRAMECHANGED | SWP_SHOWWINDOW);
    } else {
        SetWindowLongPtrW(wnd, GWL_STYLE, savedStyle);
        SetWindowPlacement(wnd, &savedPlace);
        SetWindowPos(wnd, nullptr, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    }
    fullscreen = on;
    {
        std::lock_guard l(snapMu);
        snap.fullscreen = on;
    }
    resizeBounds();
    playerSendJson(on ? L"{\"type\":\"fullscreen\",\"on\":true}" : L"{\"type\":\"fullscreen\",\"on\":false}");
    if (controller) controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
}

void playerSendJson(const std::wstring& json) {
    if (webview) webview->PostWebMessageAsJson(json.c_str());
}

void playerSendCommand(const wchar_t* name) {
    playerSendJson(std::wstring(L"{\"type\":\"cmd\",\"name\":\"") + name + L"\"}");
}

void playerSendSeekBy(int deltaSeconds) {
    playerSendJson(L"{\"type\":\"cmd\",\"name\":\"seekBy\",\"delta\":" + std::to_wstring(deltaSeconds) + L"}");
}

void playerSeekTo(double seconds) {
    if (!(seconds >= 0)) seconds = 0;
    {
        std::lock_guard l(snapMu);
        if (snap.dur > 0) seconds = std::clamp(seconds, 0.0, snap.dur);
        snap.pos = seconds;
        snap.at = mono();
    }
    long long ms = std::llround(seconds * 1000.0);
    playerSendJson(L"{\"type\":\"cmd\",\"name\":\"seek\",\"posMs\":" + std::to_wstring(ms) + L"}");
}

void playerSetPlaying(bool playing) {
    {
        std::lock_guard l(snapMu);
        double now = mono();
        if (snap.playing) snap.pos = std::clamp(snap.pos + (now - snap.at), 0.0, std::max(snap.dur, 0.0));
        snap.playing = playing;
        snap.at = now;
    }
    onPlayerStateChanged();
}

PlaybackSnapshot playerSnapshot() {
    std::lock_guard l(snapMu);
    return snap;
}

double playerMonoNow() { return mono(); }
