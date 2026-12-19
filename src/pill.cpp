// Velo: a small glass player that bends whatever is behind it.
// It watches the desktop under itself (it is left out of captures, so it never
// sees itself), draws it through a lens, and drives the player through
// Windows' own media controls. Nothing is sent anywhere, and nothing is saved
// but the window's place.
#define NOMINMAX
#include <windows.h>
#include <windowsx.h>
#include <shellapi.h>
#include <shlwapi.h>
#include <d3d11_1.h>
#include <dxgi1_6.h>
#include <dcomp.h>
#include <dwmapi.h>
#include <d2d1_1.h>
#include <dwrite.h>
#include <wincodec.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <wrl/client.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Media.Control.h>
#include <winrt/Windows.Storage.Streams.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cwctype>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#include "glass_vs.h"
#include "glass_ps.h"
#include "player.h"
using Microsoft::WRL::ComPtr;
namespace mc = winrt::Windows::Media::Control;
namespace ws = winrt::Windows::Storage::Streams;

constexpr float W = 500, H = 116;
constexpr int MARGIN = 64; // how much desktop round the window the lens may use
constexpr UINT WM_SHOT = WM_APP + 1, WM_SHOWPILL = WM_APP + 2, WM_TRACE = WM_APP + 3, WM_LEAVE = WM_APP + 4, WM_SHOWPLAYER = WM_APP + 5;
enum Hit { None, Prev, Play, Next, Seek, Close, Cover, Body, Resize };
enum Cmd { CPrev = 1, CPlay = 2, CNext = 4, CSeek = 8 };
enum StyleId { StyleGlass = 0, StyleFrosted, StyleNeon, StyleSmoked, StyleCrystal, StyleCount };

bool russian = PRIMARYLANGID(GetUserDefaultUILanguage()) == LANG_RUSSIAN;
const wchar_t* say(const wchar_t* en, const wchar_t* ru) { return russian ? ru : en; }
const wchar_t* styleNamesEn[StyleCount] = {L"Glass", L"Frosted", L"Neon", L"Smoked", L"Crystal"};
const wchar_t* styleNamesRu[StyleCount] = {L"Стекло", L"Матовое", L"Неон", L"Дымчатое", L"Кристалл"};
// refraction multiplier, extra frost radius, and album-art tint strength
const float styleLook[StyleCount][3] = {
    {1.00f, 0.0f, 0.00f}, // Glass: neutral, no album-art dye
    {0.42f, 5.5f, 0.78f}, // Frosted
    {0.90f, 0.4f, 1.65f}, // Neon
    {0.62f, 3.0f, 0.85f}, // Smoked
    {0.45f, 0.0f, 0.20f}, // Crystal
};

HWND wnd;
float baseS = 1;                 // system DPI scale
std::atomic<float> zoom{1.f};    // user scale, 0.65 .. 2.5
std::atomic<int> style{StyleGlass};
float pixScale() { return baseS * zoom.load(); }
bool resizeDrag = false;
float zoomStart = 1.f;
POINT resizeCursorStart{};
int resizeWStart = 0, resizeHStart = 0;
HANDLE wake, showEv;
std::atomic<bool> run{true}, shot{false}, over{false}, seeking{false}, dragging{false}, wanted{true};
std::atomic<LONG> grabX{0}, grabY{0};
std::atomic<bool> newsOfSong{false}, newSessions{false}, musicOn{false}, playerOn{false}, ours{false}; // ours: the song is Spotifast's
std::atomic<bool> lastSourcePlayer{false}; // which source the pill showed last, for when both are quiet
std::atomic<DWORD> playerPid{0};
// `--demo a.png|b.png`: plays those covers to a drummer of its own, glides, and films itself.
constexpr int FILM = 300;
std::atomic<int> film{0};
LONGLONG filmed = 0;
std::wstring demo;
std::atomic<int> trace{0}; // `--trace`: the next so many hundredths of a second of hearing go to trace.txt
// What the music does, each 0..1 against its own recent loudest.
struct Ear {
    std::atomic<float> bass{0}, mid{0}, treb{0}, force{0};
    std::atomic<int> beats{0};
} ear;
std::atomic<int> hover{None};
std::atomic<float> mx{0}, my{0}, seekTo{0};

struct Song {
    std::wstring title, artist;
    bool playing = false, any = false;
    double pos = 0, dur = 0;
    LONGLONG at = 0;
    std::vector<uint8_t> art;
    int artNo = 0;
};
std::mutex mu;
Song song;
int cmds = 0;
double cmdSeek = 0;

// ---- data URL (base64) decode -------------------------------------------

inline int b64Val(wchar_t c) {
    if (c >= L'A' && c <= L'Z') return int(c - L'A');
    if (c >= L'a' && c <= L'z') return int(c - L'a') + 26;
    if (c >= L'0' && c <= L'9') return int(c - L'0') + 52;
    if (c == L'+') return 62;
    if (c == L'/') return 63;
    return -1;
}

bool decodeDataUrl(const std::wstring& dataUrl, std::vector<uint8_t>& out) {
    out.clear();
    const wchar_t* p = wcsstr(dataUrl.c_str(), L"base64,");
    if (!p) return false;
    p += 7;
    std::vector<uint8_t> buf;
    int val = 0, bits = 0;
    for (; *p; p++) {
        int d = b64Val(*p);
        if (d < 0) continue;
        val = (val << 6) | d;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            buf.push_back(uint8_t((val >> bits) & 0xFF));
        }
    }
    out = std::move(buf);
    return !out.empty();
}

LONGLONG ticks() {
    LARGE_INTEGER t;
    QueryPerformanceCounter(&t);
    return t.QuadPart;
}
double seconds(LONGLONG t) {
    static const double f = [] { LARGE_INTEGER x; QueryPerformanceFrequency(&x); return double(x.QuadPart); }();
    return t / f;
}
double position(const Song& s) {
    double p = s.pos + (s.playing ? seconds(ticks() - s.at) : 0);
    return s.dur > 0 ? std::clamp(p, 0.0, s.dur) : 0;
}
void command(int c) {
    { std::lock_guard l(mu); cmds |= c; }
    SetEvent(wake);
}

// ---- the two sources of the pill ------------------------------------------
// The compact pill is one player with two forms. Its large form is the media
// player window; when that window is away, the pill follows its video. When
// Windows plays music instead, it follows the music session as before.

Song currentMusic() {
    std::lock_guard l(mu);
    Song s;
    s.title = song.title; s.artist = song.artist; s.playing = song.playing; s.any = song.any;
    s.pos = song.pos; s.dur = song.dur; s.at = song.at;
    return s;
}

bool leadsPlayer(const Song& m, const PlaybackSnapshot& ps) {
    if (!(ps.ready && ps.hasMedia && ps.dur > 0)) return false;
    if (ps.playing) { lastSourcePlayer = true; return true; }
    if (m.playing) { lastSourcePlayer = false; return false; }
    return lastSourcePlayer.load();
}

// The song the pill draws right now. `knownArtNo` lets it copy the cover only
// when it changed; the player has no cover of its own (the Glass stays clear).
Song displaySong(int knownArtNo, bool& fromPlayer, PlaybackSnapshot* psOut = nullptr) {
    PlaybackSnapshot ps = playerSnapshot();
    Song m;
    {
        std::lock_guard l(mu);
        m.title = song.title; m.artist = song.artist; m.playing = song.playing; m.any = song.any;
        m.pos = song.pos; m.dur = song.dur; m.at = song.at; m.artNo = song.artNo;
        if (song.artNo != knownArtNo) m.art = song.art;
    }
    fromPlayer = leadsPlayer(m, ps);
    if (psOut) *psOut = ps;
    if (!fromPlayer) return m;
    Song s;
    s.title = ps.title.empty() ? L"Velo Player" : ps.title;
    s.artist = say(L"Velo \u00b7 Player", L"Velo \u00b7 \u041f\u043b\u0435\u0435\u0440");
    s.any = true;
    s.playing = ps.playing;
    s.dur = ps.dur;
    double p = ps.pos + (ps.playing ? std::max(0.0, playerMonoNow() - ps.at) : 0.0);
    s.pos = ps.dur > 0 ? std::clamp(p, 0.0, ps.dur) : std::max(0.0, p);
    s.at = ticks();
    static std::wstring lastPlayerThumb;
    static int playerThumbSeq = 0;
    if (!ps.thumbnail.empty()) {
        if (ps.thumbnail != lastPlayerThumb) {
            lastPlayerThumb = ps.thumbnail;
            playerThumbSeq++;
            decodeDataUrl(ps.thumbnail, s.art);
        }
        s.artNo = playerThumbSeq;
    } else {
        lastPlayerThumb.clear();
        playerThumbSeq = 0;
        s.artNo = -2; // no cover: clears any album-art dye
    }
    return s;
}

void uiTogglePlay() {
    Song m = currentMusic();
    PlaybackSnapshot ps = playerSnapshot();
    if (leadsPlayer(m, ps)) {
        playerSetPlaying(!ps.playing);
        playerSendCommand(L"toggle");
        lastSourcePlayer = true;
    } else {
        { std::lock_guard g(mu); song.pos = position(song); song.at = ticks(); song.playing = !song.playing; }
        command(CPlay);
    }
}

void uiStep(int dir) {
    Song m = currentMusic();
    if (leadsPlayer(m, playerSnapshot())) {
        playerSendSeekBy(dir < 0 ? -10 : 10);
        lastSourcePlayer = true;
    } else {
        command(dir < 0 ? CPrev : CNext);
    }
}

void uiSeek(double frac) {
    frac = std::clamp(frac, 0.0, 1.0);
    Song m = currentMusic();
    PlaybackSnapshot ps = playerSnapshot();
    if (leadsPlayer(m, ps)) {
        if (ps.dur > 0) {
            playerSeekTo(frac * ps.dur);
            lastSourcePlayer = true;
        }
    } else {
        { std::lock_guard g(mu); song.pos = cmdSeek = song.dur * frac; song.at = ticks(); cmds |= CSeek; }
        SetEvent(wake);
    }
}

// ---- the player -----------------------------------------------------------

mc::GlobalSystemMediaTransportControlsSession pick(const mc::GlobalSystemMediaTransportControlsSessionManager& m) {
    for (auto s : m.GetSessions()) {
        std::wstring id(s.SourceAppUserModelId());
        for (auto& c : id) c = wchar_t(towlower(c));
        if (id.find(L"spotifast") != id.npos) return s;
    }
    return m.GetCurrentSession();
}

void mediaThread() {
    winrt::init_apartment();
    mc::GlobalSystemMediaTransportControlsSessionManager m{nullptr};
    std::wstring key;
    uint64_t artHash = 0;
    ULONGLONG hold = 0, freshAt = 0, heardAt = 0, sentAt = 0, goneAt = 0;
    mc::GlobalSystemMediaTransportControlsSession heard{nullptr}; // the one whose events wake us
    winrt::event_token e1{}, e2{}, e3{};
    auto deaf = [&] {
        try { if (heard) { heard.MediaPropertiesChanged(e1); heard.PlaybackInfoChanged(e2); heard.TimelinePropertiesChanged(e3); } } catch (...) {}
        heard = nullptr;
    };
    while (run) {
        try {
            if (!m) {
                m = mc::GlobalSystemMediaTransportControlsSessionManager::RequestAsync().get();
                m.SessionsChanged([](auto&&, auto&&) { newSessions = true; SetEvent(wake); });
            }
            auto s = pick(m);
            if (s && (!heard || GetTickCount64() - heardAt > 60000 || newSessions.exchange(false) || heard.SourceAppUserModelId() != s.SourceAppUserModelId())) {
                deaf();
                heard = s;
                heardAt = GetTickCount64();
                e1 = heard.MediaPropertiesChanged([](auto&&, auto&&) { newsOfSong = true; SetEvent(wake); });
                e2 = heard.PlaybackInfoChanged([](auto&&, auto&&) { SetEvent(wake); });
                e3 = heard.TimelinePropertiesChanged([](auto&&, auto&&) { SetEvent(wake); });
            }
            int c;
            double to;
            { std::lock_guard l(mu); c = cmds; cmds = 0; to = cmdSeek; }
            if (s && c) {
                if (c & CPrev) s.TrySkipPreviousAsync().get();
                if (c & CNext) s.TrySkipNextAsync().get();
                if (c & CPlay) s.TryTogglePlayPauseAsync().get();
                if (c & CSeek) s.TryChangePlaybackPositionAsync(int64_t(to * 1e7)).get();
                sentAt = GetTickCount64();
                if (c & (CPlay | CSeek)) hold = sentAt + 900; // the player needs a moment to say the same
            }
            if (!s) {
                if (!goneAt) goneAt = GetTickCount64();
                if (GetTickCount64() - goneAt < 1500) { // it may only be changing songs
                    WaitForSingleObject(wake, 60);
                    continue;
                }
                musicOn = false;
                std::lock_guard l(mu);
                if (song.any) { int no = song.artNo + 1; song = Song{}; song.artNo = no; }
                key.clear();
                artHash = 0;
                deaf();
            } else {
                auto p = s.TryGetMediaPropertiesAsync().get();
                auto t = s.GetTimelineProperties();
                auto i = s.GetPlaybackInfo();
                if (!p || !t || !i) { // between two songs it may have no answer yet
                    WaitForSingleObject(wake, 60);
                    continue;
                }
                goneAt = 0;
                std::wstring who(s.SourceAppUserModelId());
                for (auto& q : who) q = wchar_t(towlower(q));
                ours = who.find(L"spotifast") != who.npos;
                std::wstring ti(p.Title()), ar(p.Artist()), k = ti + L"\n" + ar;
                bool playing = i.PlaybackStatus() == mc::GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing;
                double pos = t.Position().count() / 1e7, dur = t.EndTime().count() / 1e7;
                if (playing) pos += std::clamp(std::chrono::duration<double>(winrt::clock::now() - t.LastUpdatedTime()).count(), 0.0, 36000.0);
                bool fresh = k != key;
                if (newsOfSong.exchange(false) || fresh) freshAt = GetTickCount64();
                key = k;
                std::vector<uint8_t> art;
                bool got = false;
                if (GetTickCount64() - freshAt < 6000) { // the cover can come after the name
                    if (auto th = p.Thumbnail()) {
                        auto st = th.OpenReadAsync().get();
                        if (!st) throw winrt::hresult_error(E_FAIL);
                        uint32_t n = uint32_t(std::min<uint64_t>(st.Size(), 16u << 20));
                        ws::Buffer b(n);
                        auto r = st.ReadAsync(b, n, ws::InputStreamOptions::None).get();
                        uint64_t hash = 14695981039346656037ull;
                        for (uint32_t q = 0; q < r.Length(); q++) hash = (hash ^ r.data()[q]) * 1099511628211ull;
                        if (r.Length() && hash != artHash) {
                            art.assign(r.data(), r.data() + r.Length());
                            artHash = hash;
                            got = true;
                        }
                    }
                }
                musicOn = playing;
                std::lock_guard l(mu);
                if (fresh) { song.title = ti; song.artist = ar; }
                song.any = !ti.empty();
                song.dur = dur;
                if (fresh || GetTickCount64() > hold) { song.playing = playing; song.pos = pos; song.at = ticks(); }
                if (got) { song.art = std::move(art); song.artNo++; }
            }
        } catch (...) {
            m = nullptr;
            Sleep(500);
        }
        ULONGLONG n = GetTickCount64();
        WaitForSingleObject(wake, n - sentAt < 3000 || n - freshAt < 3000 ? 40 : 400);
    }
    deaf();
}

// ---- hearing --------------------------------------------------------------

// Listens to what Spotifast itself plays, so that games and calls do not shake
// the glass. Another player is heard through the speakers' own mix.
struct Opened : winrt::implements<Opened, IActivateAudioInterfaceCompletionHandler> {
    HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    ~Opened() { CloseHandle(done); }
    HRESULT __stdcall ActivateCompleted(IActivateAudioInterfaceAsyncOperation*) noexcept override { SetEvent(done); return S_OK; }
};
ComPtr<IAudioClient> openProcess(DWORD pid, WAVEFORMATEX& f) {
    AUDIOCLIENT_ACTIVATION_PARAMS a{};
    a.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    a.ProcessLoopbackParams.TargetProcessId = pid;
    a.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    PROPVARIANT v{};
    v.vt = VT_BLOB;
    v.blob.cbSize = sizeof a;
    v.blob.pBlobData = reinterpret_cast<BYTE*>(&a);
    auto h = winrt::make_self<Opened>();
    ComPtr<IActivateAudioInterfaceAsyncOperation> op;
    if (FAILED(ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &v, h.get(), &op)) || WaitForSingleObject(h->done, 3000) != WAIT_OBJECT_0) return nullptr;
    HRESULT hr = E_FAIL;
    ComPtr<IUnknown> u;
    ComPtr<IAudioClient> c;
    if (FAILED(op->GetActivateResult(&hr, &u)) || FAILED(hr) || FAILED(u.As(&c))) return nullptr;
    f = {WAVE_FORMAT_PCM, 2, 48000, 48000 * 4, 4, 16, 0};
    if (FAILED(c->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, 400000, 0, &f, nullptr))) return nullptr;
    return c;
}
ComPtr<IAudioClient> openSpeakers(WAVEFORMATEX& f) {
    ComPtr<IMMDeviceEnumerator> e;
    ComPtr<IMMDevice> d;
    ComPtr<IAudioClient> c;
    if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&e))) || FAILED(e->GetDefaultAudioEndpoint(eRender, eConsole, &d)) || FAILED(d->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(c.GetAddressOf())))) return nullptr;
    f = {WAVE_FORMAT_PCM, 2, 48000, 48000 * 4, 4, 16, 0};
    if (FAILED(c->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, 400000, 0, &f, nullptr))) return nullptr;
    return c;
}
void hearingThread() {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    auto quiet = [] { ear.bass = ear.mid = ear.treb = 0; };
    auto soundNow = [] { return musicOn.load() || playerOn.load(); };
    auto targetPid = [&]() -> DWORD { return ours && !playerOn.load() ? playerPid.load() : 0; };
    ULONGLONG heard = 0;
    auto listen = [&] { // opening them takes a moment, so a gap between songs does not close them
        if (soundNow()) heard = GetTickCount64();
        return run && wanted && heard && GetTickCount64() - heard < 8000;
    };
    while (run) {
        if (!listen()) { quiet(); Sleep(120); continue; }
        WAVEFORMATEX f{};
        DWORD pid = targetPid(); // Spotifast alone when it plays; otherwise the speakers, video in the big player included
        auto c = pid ? openProcess(pid, f) : nullptr;
        if (!c) c = openSpeakers(f);
        ComPtr<IAudioCaptureClient> cap;
        if (!c || FAILED(c->GetService(IID_PPV_ARGS(&cap))) || FAILED(c->Start())) { quiet(); Sleep(1500); continue; }
        // bands: below 120 Hz, 350 to 2500, above 5000
        const float kl = 1 - std::exp(-6.2832f * 120 / 48000), k1 = 1 - std::exp(-6.2832f * 350 / 48000), k2 = 1 - std::exp(-6.2832f * 2500 / 48000), k3 = 1 - std::exp(-6.2832f * 5000 / 48000);
        float l1 = 0, l2 = 0, l3 = 0, m1 = 0, m2 = 0, h1 = 0, h2 = 0, top[3]{.02f, .02f, .01f}, env[3]{}, past[9]{};
        int turn = 0;
        double e[3]{};
        int n = 0;
        ULONGLONG beatAt = 0;
        while (listen() && pid == targetPid()) {
            UINT32 ready = 0;
            if (FAILED(cap->GetNextPacketSize(&ready))) break;
            if (!ready) { if (!soundNow()) quiet(); Sleep(4); continue; }
            BYTE* data;
            UINT32 frames;
            DWORD flags;
            if (FAILED(cap->GetBuffer(&data, &frames, &flags, nullptr, nullptr))) break;
            auto* q = reinterpret_cast<int16_t*>(data);
            for (UINT32 i = 0; i < frames; i++) {
                float x = flags & AUDCLNT_BUFFERFLAGS_SILENT ? 0 : (q[i * 2] + q[i * 2 + 1]) / 65536.f;
                l1 += (x - l1) * kl; l2 += (l1 - l2) * kl; l3 += (l2 - l3) * kl;
                m1 += (x - m1) * k2; m2 += (m1 - m2) * k1;
                h1 += (x - h1) * k3; h2 += (x - h1 - h2) * k3;
                float b = l3, m = m1 - m2, t = x - h1 - h2;
                e[0] += b * b; e[1] += m * m; e[2] += t * t;
                if (++n < 480) continue; // every 10 ms
                float v[3];
                for (int k = 0; k < 3; k++) {
                    v[k] = float(std::sqrt(e[k] / n));
                    top[k] = std::max({top[k] * .9985f, v[k], .0015f}); // forgets a loud part in some seconds
                    float to = v[k] / top[k];
                    env[k] += (to - env[k]) * (to > env[k] ? .75f : k ? .22f : .13f);
                    e[k] = 0;
                }
                n = 0;
                ear.bass = env[0]; ear.mid = env[1]; ear.treb = env[2];
                // a beat: the bass shoots up within some hundredths of a second
                float now = env[0], jump = now - *std::min_element(past, past + 9); // of the smoothed bass: the raw one trembles with its own wave
                past[turn++ % 9] = now;
                ULONGLONG t0 = GetTickCount64();
                bool struck = jump > .25f && now > .4f && t0 - beatAt > 200;
                if (struck) {
                    beatAt = t0;
                    ear.force = std::clamp(.2f + jump, .4f, 1.f);
                    ear.beats++;
                }
                if (trace > 0) {
                    static FILE* log = nullptr;
                    wchar_t w[MAX_PATH];
                    GetModuleFileNameW(nullptr, w, MAX_PATH);
                    PathRemoveFileSpecW(w);
                    PathAppendW(w, L"trace.txt");
                    if (!log) _wfopen_s(&log, w, L"w");
                    if (log) fprintf(log, "%llu pid=%lu bass=%.2f mid=%.2f treb=%.2f jump=%.2f %s\n", t0, pid, env[0], env[1], env[2], jump, struck ? "BEAT" : "");
                    if (--trace == 0 && log) { fclose(log); log = nullptr; }
                }
            }
            cap->ReleaseBuffer(frames);
        }
        c->Stop();
        quiet();
    }
}

// ---- drawing --------------------------------------------------------------

struct CB { float size[4], cap[4], valid[4], look[4], hot[4], seek[4], form[4], a0[4], b0[4], a1[4], b1[4], beat[4], ring[4], drop[12][4], pull[12][4], style[4]; };

// The drops live here: each swims round its place on a soft spring, is thrown
// by the beat's wave as it passes, flees the pointer, and swells with its band.
struct Water {
    struct Drop { float hx, r0, speed, ph; int band; float x, y, vx, vy, r, rv; };
    Drop d[8]{{54, 30, 1.0f, .6f, 0}, {132, 19, .8f, 1.9f, 1}, {214, 26, .7f, 3.1f, 0}, {276, 14, 1.1f, 4.4f, 2}, {334, 22, .9f, 5.3f, 1}, {402, 27, .75f, .1f, 0}, {446, 15, 1.2f, 2.6f, 2}, {168, 12, 1.3f, 5.9f, 2}};
    struct Spark { float x, y, vx, vy, life; int from; } sp[4]{};
    struct Ring { float at = 9999, power = 0; } ring[2];
    int beats = 0, nextRing = 0, nextSpark = 0;
    float hit = 0;
    unsigned seed = 7;
    float rnd() { seed = seed * 1664525 + 1013904223; return (seed >> 8) / 16777216.f * 2 - 1; }
    Water() { for (auto& q : d) { q.x = q.hx; q.y = 54; q.vx = q.vy = q.rv = 0; q.r = q.r0; } }
    void step(float dt, float T, float bass, float mid, float treb, bool mouse, float px, float py) {
        float band[3]{bass, mid, treb};
        if (int b = ear.beats; b != beats) {
            beats = b;
            float f = ear.force;
            hit = std::max(hit, f);
            ring[nextRing] = {30, f};
            nextRing ^= 1;
            if (f > .55f) for (int k = 0; k < (f > .8f ? 2 : 1); k++) { // a splash breaks off a big drop and falls back
                int from = int((rnd() + 1) * 4) % 8;
                float a = rnd() * 1.2f, up = rnd() > 0 ? -1.f : 1.f;
                sp[nextSpark] = {d[from].x, d[from].y, std::sin(a) * 230 * f, up * std::cos(a) * 250 * f, 1, from};
                nextSpark = (nextSpark + 1) % 4;
            }
        }
        hit *= std::exp(-dt * 7);
        const int N = 3;
        float h = dt / N;
        for (int n = 0; n < N; n++) {
            for (auto& q : ring) {
                float was = q.at;
                q.at += 980 * h;
                q.power *= std::exp(-h * 2.6f);
                for (auto& w : d) {
                    float dx = w.x - 56, dy = w.y - 54, l = std::hypot(dx, dy) + .01f;
                    if (l > was && l <= q.at) { // the wave is here
                        float k = q.power * 420 * 18 / (w.r0 + 6);
                        w.vx += dx / l * k * .35f;
                        w.vy += (w.y > 54 + rnd() * 14 ? -1 : 1) * k * (.55f + .35f * std::fabs(rnd()));
                        w.rv += q.power * 120;
                    }
                }
            }
            for (auto& w : d) {
                float t = w.speed * T, tx = w.hx + 26 * std::sin(t * .43f + w.ph) + 8 * std::sin(t * .91f + w.ph * 2), ty = 54 + 20 * std::sin(t * .57f + w.ph * 3) + 5 * std::cos(t * 1.07f + w.ph);
                float ax = (tx - w.x) * 16 - w.vx * 4.2f, ay = (ty - w.y) * 16 - w.vy * 4.2f;
                if (mouse) {
                    float dx = w.x - px, dy = w.y - py, l = std::hypot(dx, dy) + .01f, reach = w.r0 + 34;
                    if (l < reach) { float k = (1 - l / reach) * 2600; ax += dx / l * k; ay += dy / l * k; }
                }
                w.vx += ax * h;
                w.vy += ay * h;
                w.x += w.vx * h;
                w.y += w.vy * h;
                float lo = 8 + w.r * .3f, hi = 100 - w.r * .3f;
                if (w.y < lo) { w.y = lo; w.vy = std::fabs(w.vy) * .55f; w.rv += std::fabs(w.vy) * .12f; }
                if (w.y > hi) { w.y = hi; w.vy = -std::fabs(w.vy) * .55f; w.rv += std::fabs(w.vy) * .12f; }
                w.x = std::clamp(w.x, 18.f, 482.f);
                float want = w.r0 * (.80f + (w.band == 0 ? .48f : w.band == 1 ? .50f : .62f) * band[w.band]); // jelly, so it overshoots
                w.rv += ((want - w.r) * 300 - w.rv * 13) * h;
                w.r = std::clamp(w.r + w.rv * h, w.r0 * .55f, w.r0 * 1.65f);
            }
            for (auto& q : sp) if (q.life > 0) {
                auto& f = d[q.from];
                q.vx += ((f.x - q.x) * 26 - q.vx * 1.6f) * h;
                q.vy += ((f.y - q.y) * 26 - q.vy * 1.6f) * h;
                q.x += q.vx * h;
                q.y = std::clamp(q.y + q.vy * h, 12.f, 96.f);
                q.life -= h * 1.25f;
            }
        }
    }
    void put(CB& c) const {
        auto pull = [&](int i, float vx, float vy) { float v = std::hypot(vx, vy), k = std::min(v / 1100, .34f); c.pull[i][0] = v > 1 ? vx / v : 1; c.pull[i][1] = v > 1 ? vy / v : 0; c.pull[i][2] = k; };
        for (int i = 0; i < 8; i++) { c.drop[i][0] = d[i].x; c.drop[i][1] = d[i].y; c.drop[i][2] = d[i].r; c.drop[i][3] = float(i & 1); pull(i, d[i].vx, d[i].vy); }
        for (int i = 0; i < 4; i++) { float l = std::max(sp[i].life, 0.f); c.drop[8 + i][0] = sp[i].x; c.drop[8 + i][1] = sp[i].y; c.drop[8 + i][2] = l > 0 ? 8.5f * std::min(1.f, l * 3) + .01f : .01f; c.drop[8 + i][3] = float(sp[i].from & 1); pull(8 + i, sp[i].vx, sp[i].vy); }
        for (int i = 0; i < 2; i++) { c.ring[i * 2] = ring[i].at; c.ring[i * 2 + 1] = ring[i].power; }
    }
};
struct Tint { float a[4]{.93f, .95f, 1, 1}, b[4]{.93f, .95f, 1, 1}; };
#define HR(x) do { if (HRESULT hr_ = (x); FAILED(hr_)) throw winrt::hresult_error(hr_); } while (0)

struct Gfx {
    ComPtr<ID3D11Device> dev;
    ComPtr<ID3D11DeviceContext> cx;
    ComPtr<IDXGISwapChain1> sc;
    ComPtr<ID3D11RenderTargetView> rtv;
    ComPtr<IDCompositionDevice> dc;
    ComPtr<IDCompositionTarget> dt;
    ComPtr<IDCompositionVisual> dv;
    ComPtr<IDXGIOutputDuplication> dup;
    HMONITOR mon{};
    RECT mr{};
    ComPtr<ID3D11Texture2D> desk;
    bool deskOk = false;
    ULONGLONG retry = 0;
    ComPtr<ID3D11Texture2D> cap, uiRT, uiT, art;
    ComPtr<ID3D11ShaderResourceView> capV, uiV, artV, oldV;
    ComPtr<ID3D11VertexShader> vs;
    ComPtr<ID3D11PixelShader> ps;
    ComPtr<ID3D11Buffer> cb;
    ComPtr<ID3D11SamplerState> smp;
    ComPtr<ID2D1Factory> d2;
    ComPtr<ID2D1RenderTarget> rt;
    ComPtr<ID2D1SolidColorBrush> br;
    ComPtr<ID2D1StrokeStyle> round;
    ComPtr<IDWriteFactory> dw;
    ComPtr<IDWriteTextFormat> f1, f2;
    ComPtr<IWICImagingFactory> wic;
    int w = 0, h = 0, cw = 0, ch = 0;
    float scale = 1;
};

ComPtr<IDXGIAdapter1> adapterOf(HMONITOR m) {
    ComPtr<IDXGIFactory1> f;
    HR(CreateDXGIFactory1(IID_PPV_ARGS(&f)));
    ComPtr<IDXGIAdapter1> a;
    for (UINT i = 0; f->EnumAdapters1(i, a.ReleaseAndGetAddressOf()) == S_OK; i++) {
        ComPtr<IDXGIOutput> o;
        for (UINT j = 0; a->EnumOutputs(j, o.ReleaseAndGetAddressOf()) == S_OK; j++) {
            DXGI_OUTPUT_DESC d;
            o->GetDesc(&d);
            if (d.Monitor == m) return a;
        }
    }
    return nullptr;
}

void makeGfx(Gfx& g, float S) {
    g.scale = S;
    g.w = int(W * S + .5f);
    g.h = int(H * S + .5f);
    int M = int(MARGIN * S);
    g.cw = g.w + 2 * M;
    g.ch = g.h + 2 * M;
    auto ad = adapterOf(MonitorFromWindow(wnd, MONITOR_DEFAULTTONEAREST));
    HR(D3D11CreateDevice(ad.Get(), ad ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &g.dev, nullptr, &g.cx));
    ComPtr<IDXGIDevice1> xd;
    HR(g.dev.As(&xd));
    xd->SetMaximumFrameLatency(1);
    ComPtr<IDXGIAdapter> xa;
    HR(xd->GetAdapter(&xa));
    ComPtr<IDXGIFactory2> xf;
    HR(xa->GetParent(IID_PPV_ARGS(&xf)));
    DXGI_SWAP_CHAIN_DESC1 sd{};
    sd.Width = g.w;
    sd.Height = g.h;
    sd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    sd.SampleDesc.Count = 1;
    sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    sd.BufferCount = 2;
    sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
    sd.AlphaMode = DXGI_ALPHA_MODE_PREMULTIPLIED;
    HR(xf->CreateSwapChainForComposition(g.dev.Get(), &sd, nullptr, &g.sc));
    ComPtr<ID3D11Texture2D> bb;
    HR(g.sc->GetBuffer(0, IID_PPV_ARGS(&bb)));
    HR(g.dev->CreateRenderTargetView(bb.Get(), nullptr, &g.rtv));
    HR(DCompositionCreateDevice(xd.Get(), IID_PPV_ARGS(&g.dc)));
    HR(g.dc->CreateTargetForHwnd(wnd, TRUE, &g.dt));
    HR(g.dc->CreateVisual(&g.dv));
    HR(g.dv->SetContent(g.sc.Get()));
    HR(g.dt->SetRoot(g.dv.Get()));
    HR(g.dc->Commit());

    auto tex = [&](int w, int h, UINT mips, UINT bind, UINT misc, D3D11_USAGE u, UINT cpu, ComPtr<ID3D11Texture2D>& t) {
        D3D11_TEXTURE2D_DESC d{UINT(w), UINT(h), mips, 1, DXGI_FORMAT_B8G8R8A8_UNORM, {1, 0}, u, bind, cpu, misc};
        HR(g.dev->CreateTexture2D(&d, nullptr, &t));
    };
    constexpr UINT RS = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE, GM = D3D11_RESOURCE_MISC_GENERATE_MIPS;
    tex(g.cw, g.ch, 0, RS, GM, D3D11_USAGE_DEFAULT, 0, g.cap);
    HR(g.dev->CreateShaderResourceView(g.cap.Get(), nullptr, &g.capV));
    tex(g.w, g.h, 0, RS, GM, D3D11_USAGE_DEFAULT, 0, g.uiT);
    HR(g.dev->CreateShaderResourceView(g.uiT.Get(), nullptr, &g.uiV));
    tex(g.w, g.h, 1, RS, 0, D3D11_USAGE_DEFAULT, 0, g.uiRT);
    HR(g.dev->CreateVertexShader(g_vs, sizeof g_vs, nullptr, &g.vs));
    HR(g.dev->CreatePixelShader(g_ps, sizeof g_ps, nullptr, &g.ps));
    D3D11_BUFFER_DESC bd{sizeof(CB), D3D11_USAGE_DEFAULT, D3D11_BIND_CONSTANT_BUFFER};
    HR(g.dev->CreateBuffer(&bd, nullptr, &g.cb));
    D3D11_SAMPLER_DESC md{};
    md.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
    md.AddressU = md.AddressV = md.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    md.MaxAnisotropy = 1;
    md.ComparisonFunc = D3D11_COMPARISON_NEVER;
    md.MaxLOD = D3D11_FLOAT32_MAX;
    HR(g.dev->CreateSamplerState(&md, &g.smp));

    HR(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, IID_PPV_ARGS(g.d2.GetAddressOf())));
    ComPtr<IDXGISurface> sf;
    HR(g.uiRT.As(&sf));
    auto props = D2D1::RenderTargetProperties(D2D1_RENDER_TARGET_TYPE_DEFAULT, D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_PREMULTIPLIED), 96 * S, 96 * S);
    HR(g.d2->CreateDxgiSurfaceRenderTarget(sf.Get(), &props, &g.rt));
    g.rt->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
    HR(g.rt->CreateSolidColorBrush(D2D1::ColorF(1, 1, 1), &g.br));
    HR(g.d2->CreateStrokeStyle(D2D1::StrokeStyleProperties(D2D1_CAP_STYLE_ROUND, D2D1_CAP_STYLE_ROUND, D2D1_CAP_STYLE_ROUND, D2D1_LINE_JOIN_ROUND), nullptr, 0, &g.round));
    HR(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory), reinterpret_cast<IUnknown**>(g.dw.GetAddressOf())));
    auto font = [&](float px, DWRITE_FONT_WEIGHT wt, ComPtr<IDWriteTextFormat>& f) {
        HR(g.dw->CreateTextFormat(L"Segoe UI", nullptr, wt, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, px, L"ru", &f));
        f->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
        DWRITE_TRIMMING t{DWRITE_TRIMMING_GRANULARITY_CHARACTER, 0, 0};
        ComPtr<IDWriteInlineObject> e;
        g.dw->CreateEllipsisTrimmingSign(f.Get(), &e);
        f->SetTrimming(&t, e.Get());
    };
    font(17, DWRITE_FONT_WEIGHT_BOLD, g.f1);
    font(13, DWRITE_FONT_WEIGHT_SEMI_BOLD, g.f2);
    HR(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&g.wic)));
}

// Words and icons, as a white mask. The shader gives them their colour.
void drawUi(Gfx& g, const Song& s, int hov) {
    auto* b = g.br.Get();
    auto P = [](float x, float y) { return D2D1::Point2F(x, y); };
    g.rt->BeginDraw();
    g.rt->Clear(D2D1::ColorF(0, 0, 0, 0));
    auto text = [&](const std::wstring& t, IDWriteTextFormat* f, float y, float h, float a) {
        b->SetOpacity(a);
        g.rt->DrawText(t.c_str(), UINT32(t.size()), f, D2D1::RectF(102, y, 306, y + h), b, D2D1_DRAW_TEXT_OPTIONS_CLIP);
    };
    text(s.any ? s.title : L"Velo", g.f1.Get(), 20, 25, 1);
    text(s.any ? s.artist : say(L"play something", L"включи музыку"), g.f2.Get(), 43, 20, .9f);
    b->SetOpacity(1);
    auto tri = [&](D2D1_POINT_2F a, D2D1_POINT_2F c, D2D1_POINT_2F e) {
        ComPtr<ID2D1PathGeometry> p;
        ComPtr<ID2D1GeometrySink> k;
        g.d2->CreatePathGeometry(&p);
        p->Open(&k);
        k->BeginFigure(a, D2D1_FIGURE_BEGIN_FILLED);
        k->AddLine(c);
        k->AddLine(e);
        k->EndFigure(D2D1_FIGURE_END_CLOSED);
        k->Close();
        g.rt->FillGeometry(p.Get(), b);
        g.rt->DrawGeometry(p.Get(), b, 2.4f, g.round.Get());
    };
    auto bar = [&](float x, float y, float w, float h) { g.rt->FillRoundedRectangle(D2D1::RoundedRect(D2D1::RectF(x, y, x + w, y + h), 1.4f, 1.4f), b); };
    tri(P(343.5f, 48.5f), P(335, 54), P(343.5f, 59.5f));
    bar(329.6f, 46.8f, 2.6f, 14.4f);
    tri(P(424.5f, 48.5f), P(433, 54), P(424.5f, 59.5f));
    bar(435.8f, 46.8f, 2.6f, 14.4f);
    if (s.playing) {
        bar(377, 45, 5, 18);
        bar(386, 45, 5, 18);
    } else {
        tri(P(379.5f, 46.5f), P(392, 54), P(379.5f, 61.5f));
    }
    b->SetOpacity(1);
    auto arrow = [&](float x, float y, float k) {
        g.rt->DrawLine(P(x, y), P(x + 10 * k, y - 10 * k), b, 2.2f, g.round.Get());
        g.rt->DrawLine(P(x + 10 * k, y - 10 * k), P(x + 2.5f * k, y - 10 * k), b, 2.2f, g.round.Get());
        g.rt->DrawLine(P(x + 10 * k, y - 10 * k), P(x + 10 * k, y - 2.5f * k), b, 2.2f, g.round.Get());
    };
    arrow(58.5f, 51.5f, 1);
    arrow(53.5f, 56.5f, -1);
    if (over) {
        b->SetOpacity(hov == Close ? 1.f : .55f);
        g.rt->DrawLine(P(463, 50), P(471, 58), b, 1.7f, g.round.Get());
        g.rt->DrawLine(P(471, 50), P(463, 58), b, 1.7f, g.round.Get());
    }
    // subtle corner grip for resizing
    b->SetOpacity(hov == Resize ? .9f : .30f);
    g.rt->DrawLine(P(463, 89), P(474, 78), b, 1.6f, g.round.Get());
    g.rt->DrawLine(P(469, 92), P(478, 83), b, 1.6f, g.round.Get());
    b->SetOpacity(1);
    g.rt->EndDraw();
    g.cx->CopySubresourceRegion(g.uiT.Get(), 0, 0, 0, 0, g.uiRT.Get(), 0, nullptr);
    g.cx->GenerateMips(g.uiV.Get());
}

// Two colours to dye the glass with: the cover's strongest hue, and the next
// one far enough from it. A cover without colour leaves the glass clear.
Tint tintOf(const std::vector<uint8_t>& px) {
    struct Bin { double w = 0, c[3]{}; } bins[24];
    double all = 0;
    auto hueOf = [](double r, double g, double b, double mx, double mn) {
        double d = mx - mn, h = mx == r ? (g - b) / d : mx == g ? 2 + (b - r) / d : 4 + (r - g) / d;
        return h < 0 ? h + 6 : h;
    };
    for (size_t i = 0; i + 3 < px.size(); i += 4) {
        double c[3]{px[i + 2] / 255.0, px[i + 1] / 255.0, px[i] / 255.0}, mx = std::max({c[0], c[1], c[2]}), mn = std::min({c[0], c[1], c[2]}), d = mx - mn;
        if (d < .10) continue;
        double w = d * d * (.35 + mx);
        all += w;
        auto& b = bins[int(hueOf(c[0], c[1], c[2], mx, mn) * 4) % 24];
        b.w += w;
        for (int k = 0; k < 3; k++) b.c[k] += c[k] * w;
    }
    double strength = std::clamp(all / (px.size() / 4) / .035, 0.0, 1.0);
    auto sum = [&](int i) { return bins[(i + 23) % 24].w * .6 + bins[i].w + bins[(i + 1) % 24].w * .6; };
    int one = 0, two = -1;
    for (int i = 1; i < 24; i++) if (sum(i) > sum(one)) one = i;
    for (int i = 0; i < 24; i++) { int gap = std::abs(i - one); gap = std::min(gap, 24 - gap); if (gap >= 3 && sum(i) > .10 * sum(one) && (two < 0 || sum(i) > sum(two))) two = i; }
    auto colour = [&](int i, float* o) {
        double c[3]{}, w = 0;
        for (int q : {(i + 23) % 24, i, (i + 1) % 24}) { w += bins[q].w; for (int k = 0; k < 3; k++) c[k] += bins[q].c[k]; }
        double mx = 1e-6, mn = 9;
        for (auto& x : c) { x /= std::max(w, 1e-9); mx = std::max(mx, x); mn = std::min(mn, x); }
        // bright, so that the glass is dyed and not darkened
        double sat = std::clamp((mx - mn) / mx * 1.1, .30, .80) * strength, d = std::max(mx - mn, 1e-6);
        for (int k = 0; k < 3; k++) o[k] = float(1 - sat * (mx - c[k]) / d);
    };
    Tint t;
    if (strength < .02) return t;
    colour(one, t.a);
    if (two >= 0) colour(two, t.b);
    else { // one hue only: lean to its neighbour on the wheel
        double mx = std::max({t.a[0], t.a[1], t.a[2]}), mn = std::min({t.a[0], t.a[1], t.a[2]}), d = std::max(mx - mn, 1e-6), h = std::fmod(hueOf(t.a[0], t.a[1], t.a[2], mx, mn) + .85, 6.0);
        for (int k = 0; k < 3; k++) { double q = std::fmod(5 - 2 * k + h, 6.0), v = std::clamp(std::min(q, 4 - q), 0.0, 1.0); t.b[k] = float(mx - d * v); }
    }
    return t;
}

bool loadArt(Gfx& g, const std::vector<uint8_t>& bytes, Tint& tint) {
    if (g.artV) g.oldV = g.artV;
    g.art.Reset();
    g.artV.Reset();
    if (bytes.empty()) return false;
    ComPtr<IStream> st;
    st.Attach(SHCreateMemStream(bytes.data(), UINT(bytes.size())));
    ComPtr<IWICBitmapDecoder> d;
    ComPtr<IWICBitmapFrameDecode> f;
    if (!st || FAILED(g.wic->CreateDecoderFromStream(st.Get(), nullptr, WICDecodeMetadataCacheOnDemand, &d)) || FAILED(d->GetFrame(0, &f))) return false;
    UINT w = 0, h = 0;
    f->GetSize(&w, &h);
    if (!w || !h) return false;
    UINT side = std::min(w, h), px = UINT(62 * g.scale + .5f);
    ComPtr<IWICBitmapClipper> c;
    g.wic->CreateBitmapClipper(&c);
    WICRect r{INT(w - side) / 2, INT(h - side) / 2, INT(side), INT(side)};
    c->Initialize(f.Get(), &r);
    ComPtr<IWICFormatConverter> v;
    g.wic->CreateFormatConverter(&v);
    if (FAILED(v->Initialize(c.Get(), GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom))) return false;
    ComPtr<IWICBitmapScaler> z;
    g.wic->CreateBitmapScaler(&z);
    z->Initialize(v.Get(), px, px, WICBitmapInterpolationModeHighQualityCubic);
    std::vector<uint8_t> buf(size_t(px) * px * 4);
    if (FAILED(z->CopyPixels(nullptr, px * 4, UINT(buf.size()), buf.data()))) return false;
    tint = tintOf(buf);
    D3D11_TEXTURE2D_DESC t{px, px, 1, 1, DXGI_FORMAT_B8G8R8A8_UNORM, {1, 0}, D3D11_USAGE_IMMUTABLE, D3D11_BIND_SHADER_RESOURCE};
    D3D11_SUBRESOURCE_DATA sd{buf.data(), px * 4};
    if (SUCCEEDED(g.dev->CreateTexture2D(&t, &sd, &g.art))) g.dev->CreateShaderResourceView(g.art.Get(), nullptr, &g.artV);
    return true;
}

bool openDup(Gfx& g) {
    if (GetTickCount64() < g.retry) return false;
    g.retry = GetTickCount64() + 500;
    g.dup.Reset();
    HMONITOR want = MonitorFromWindow(wnd, MONITOR_DEFAULTTONEAREST);
    ComPtr<IDXGIDevice> xd;
    HR(g.dev.As(&xd));
    ComPtr<IDXGIAdapter> a;
    HR(xd->GetAdapter(&a));
    ComPtr<IDXGIOutput> o;
    for (UINT i = 0; a->EnumOutputs(i, o.ReleaseAndGetAddressOf()) == S_OK; i++) {
        DXGI_OUTPUT_DESC d;
        o->GetDesc(&d);
        if (d.Monitor != want) continue;
        ComPtr<IDXGIOutput1> o1;
        if (FAILED(o.As(&o1)) || FAILED(o1->DuplicateOutput(g.dev.Get(), &g.dup))) return false;
        g.mon = want;
        g.mr = d.DesktopCoordinates;
        g.desk.Reset();
        g.deskOk = false;
        return true;
    }
    return false;
}

// Takes what changed on the screen. True when it touches `around`.
bool takeFrame(Gfx& g, UINT wait, const RECT& around) {
    DXGI_OUTDUPL_FRAME_INFO fi{};
    ComPtr<IDXGIResource> res;
    HRESULT hr = g.dup->AcquireNextFrame(wait, &fi, &res);
    if (hr == DXGI_ERROR_WAIT_TIMEOUT) return false;
    if (FAILED(hr)) {
        g.dup.Reset();
        return false;
    }
    bool touch = false;
    ComPtr<ID3D11Texture2D> t;
    if (fi.LastPresentTime.QuadPart && SUCCEEDED(res.As(&t))) {
        D3D11_TEXTURE2D_DESC d;
        t->GetDesc(&d);
        if (!g.desk) {
            D3D11_TEXTURE2D_DESC n{d.Width, d.Height, 1, 1, d.Format, {1, 0}, D3D11_USAGE_DEFAULT, D3D11_BIND_SHADER_RESOURCE};
            HR(g.dev->CreateTexture2D(&n, nullptr, &g.desk));
            g.deskOk = false;
        }
        static std::vector<uint8_t> meta;
        std::vector<RECT> rs;
        bool all = !g.deskOk || !fi.TotalMetadataBufferSize;
        if (!all) {
            meta.resize(std::max<size_t>(meta.size(), fi.TotalMetadataBufferSize));
            UINT n = 0;
            auto* mv = reinterpret_cast<DXGI_OUTDUPL_MOVE_RECT*>(meta.data());
            if (SUCCEEDED(g.dup->GetFrameMoveRects(UINT(meta.size()), mv, &n)))
                for (UINT i = 0; i < n / sizeof *mv; i++) rs.push_back(mv[i].DestinationRect);
            else all = true;
            auto* dr = reinterpret_cast<RECT*>(meta.data());
            if (SUCCEEDED(g.dup->GetFrameDirtyRects(UINT(meta.size()), dr, &n)))
                for (UINT i = 0; i < n / sizeof *dr; i++) rs.push_back(dr[i]);
            else all = true;
        }
        if (all) {
            g.cx->CopyResource(g.desk.Get(), t.Get());
            touch = true;
        } else {
            for (auto& r : rs) {
                D3D11_BOX b{UINT(std::max(0L, r.left)), UINT(std::max(0L, r.top)), 0, UINT(std::min<LONG>(r.right, d.Width)), UINT(std::min<LONG>(r.bottom, d.Height)), 1};
                if (b.right <= b.left || b.bottom <= b.top) continue;
                g.cx->CopySubresourceRegion(g.desk.Get(), 0, b.left, b.top, 0, t.Get(), 0, &b);
                RECT x, q{r.left + g.mr.left, r.top + g.mr.top, r.right + g.mr.left, r.bottom + g.mr.top};
                if (IntersectRect(&x, &q, &around)) touch = true;
            }
        }
        g.deskOk = true;
    }
    g.dup->ReleaseFrame();
    return touch;
}

// The pill over the desktop round it, as shot.png. Only by `Velo.exe --shot`:
// screenshots leave the window out, so this is the one way to see it in a file.
void savePng(Gfx& g, const wchar_t* name) {
    auto grab = [&](ID3D11Texture2D* src, UINT w, UINT h) {
        D3D11_TEXTURE2D_DESC d{w, h, 1, 1, DXGI_FORMAT_B8G8R8A8_UNORM, {1, 0}, D3D11_USAGE_STAGING, 0, D3D11_CPU_ACCESS_READ};
        ComPtr<ID3D11Texture2D> s;
        HR(g.dev->CreateTexture2D(&d, nullptr, &s));
        g.cx->CopySubresourceRegion(s.Get(), 0, 0, 0, 0, src, 0, nullptr);
        D3D11_MAPPED_SUBRESOURCE m;
        HR(g.cx->Map(s.Get(), 0, D3D11_MAP_READ, 0, &m));
        std::vector<uint8_t> o(size_t(w) * h * 4);
        for (UINT y = 0; y < h; y++) memcpy(&o[size_t(y) * w * 4], static_cast<uint8_t*>(m.pData) + size_t(y) * m.RowPitch, w * 4);
        g.cx->Unmap(s.Get(), 0);
        return o;
    };
    ComPtr<ID3D11Texture2D> bb;
    g.sc->GetBuffer(0, IID_PPV_ARGS(&bb));
    auto a = grab(bb.Get(), g.w, g.h), b = grab(g.cap.Get(), g.cw, g.ch);
    int M = int(MARGIN * g.scale);
    for (int y = 0; y < g.h; y++)
        for (int x = 0; x < g.w; x++) {
            uint8_t *p = &a[(size_t(y) * g.w + x) * 4], *q = &b[(size_t(y + M) * g.cw + x + M) * 4];
            for (int k = 0; k < 3; k++) q[k] = uint8_t(std::min(255, p[k] + q[k] * (255 - p[3]) / 255));
        }
    for (size_t i = 3; i < b.size(); i += 4) b[i] = 255;
    wchar_t path[MAX_PATH];
    GetModuleFileNameW(nullptr, path, MAX_PATH);
    PathRemoveFileSpecW(path);
    PathAppendW(path, name);
    ComPtr<IWICStream> st;
    g.wic->CreateStream(&st);
    if (FAILED(st->InitializeFromFilename(path, GENERIC_WRITE))) return;
    ComPtr<IWICBitmapEncoder> e;
    ComPtr<IWICBitmapFrameEncode> f;
    g.wic->CreateEncoder(GUID_ContainerFormatPng, nullptr, &e);
    e->Initialize(st.Get(), WICBitmapEncoderNoCache);
    e->CreateNewFrame(&f, nullptr);
    f->Initialize(nullptr);
    f->SetSize(g.cw, g.ch);
    WICPixelFormatGUID pf = GUID_WICPixelFormat32bppBGRA;
    f->SetPixelFormat(&pf);
    f->WritePixels(g.ch, g.cw * 4, UINT(b.size()), b.data());
    f->Commit();
    e->Commit();
}

void draw() {
    const float S = pixScale();
    Gfx g;
    makeGfx(g, S);
    const int M = int(MARGIN * S);
    int artNo = -1, lastStyle = -1;
    std::wstring shown;
    float play = 0, bass = 0, mid = 0, treb = 0, T = 40, hots[4]{}, in = 0, px = 250, py = 0;
    bool capStale = true;
    float pop = 0, popV = 0, open = 0, openV = 0, hotCover = 0, wave = 1, melt = 1;
    Tint was, is;
    Water water;
    RECT lastRect{};
    LONGLONG last = ticks();
    while (run) {
        if (int(W * pixScale() + .5f) != g.w || int(H * pixScale() + .5f) != g.h) return;
        if (!wanted && pop <= 0) { // put away: nothing to watch, nothing to draw
            g.dup.Reset();
            g.deskOk = false;
            capStale = true;
            WaitForSingleObject(showEv, 1000);
            last = ticks();
            continue;
        }
        RECT r;
        GetWindowRect(wnd, &r);
        bool drag = dragging;
        if (drag) { // the picture is drawn for where the window is about to be
            POINT p;
            GetCursorPos(&p);
            r = {p.x - grabX, p.y - grabY, p.x - grabX + g.w, p.y - grabY + g.h};
        } else if (!demo.empty()) {
            static const RECT at0 = r;
            static const LONGLONG t0 = ticks();
            double t = seconds(ticks() - t0);
            int x = int(at0.left + 330 * std::sin(t * .55)), y = int(at0.top + 46 * std::sin(t * .83));
            r = {x, y, x + g.w, y + g.h};
            drag = true;
        }
        RECT cr{r.left - M, r.top - M, r.left - M + g.cw, r.top - M + g.ch};
        if (g.dup && MonitorFromWindow(wnd, MONITOR_DEFAULTTONEAREST) != g.mon) { g.dup.Reset(); g.retry = 0; }
        bool fromPlayer = false;
        Song s = displaySong(artNo, fromPlayer);
        bool artChange = s.artNo != artNo;
        bool anim = s.playing || over || play > .01f || in > .01f || seeking || drag || wave < 1 || melt < 1 || pop < .999f || open < .999f || !wanted;
        UINT wait = drag ? 0 : anim ? 5 : 60;
        if (!g.dup && !openDup(g)) Sleep(wait);
        if (g.dup && takeFrame(g, wait, cr)) capStale = true;
        bool step = !EqualRect(&r, &lastRect);
        if (step) { lastRect = r; capStale = true; }
        int hv = hover;
        int st = std::clamp(style.load(), 0, int(StyleCount) - 1);
        bool restyle = st != lastStyle;
        std::wstring now = s.title + L"\n" + s.artist + (s.playing ? L"1" : L"0") + (over ? L"1" : L"0") + (hv == Close ? L"1" : L"0") + (hv == Resize ? L"1" : L"0") + (s.any ? L"1" : L"0");
        bool ui = now != shown;
        float dt = float(seconds(ticks() - last));
        if (!(capStale || ui || restyle || artChange || shot || (anim && dt > .0105f) || dt > 1)) {
            if (drag) DwmFlush();
            continue;
        }
        last = ticks();
        lastStyle = st;
        dt = std::min(dt, .1f);
        if (artChange) {
            artNo = s.artNo;
            Tint next;
            melt = g.artV ? 0.f : 1.f;
            if (loadArt(g, s.art, next) && memcmp(&next, &is, sizeof next)) { was = is; is = next; wave = 0; }
        }
        if (ui) { shown = now; drawUi(g, s, hv); }

        RECT v{};
        IntersectRect(&v, &cr, &g.mr);
        if (capStale && g.deskOk && !IsRectEmpty(&v)) {
            D3D11_BOX b{UINT(v.left - g.mr.left), UINT(v.top - g.mr.top), 0, UINT(v.right - g.mr.left), UINT(v.bottom - g.mr.top), 1};
            g.cx->CopySubresourceRegion(g.cap.Get(), 0, v.left - cr.left, v.top - cr.top, 0, g.desk.Get(), 0, &b);
            g.cx->GenerateMips(g.capV.Get());
            capStale = false;
        }

        auto go = [&](float& x, float to, float speed) { x += (to - x) * (1 - std::exp(-dt * speed)); };
        go(play, s.playing ? 1.f : 0.f, 3);
        go(in, over ? 1.f : 0.f, 7);
        if (over) { go(px, mx, 14); go(py, my, 14); }
        water.step(dt, T, bass, mid, treb, over && !dragging, mx, my);
        for (int k = 0; k < 4; k++) go(hots[k], hv == Prev + k || (k == 3 && seeking) ? 1.f : 0.f, 16);
        go(bass, ear.bass, 38);
        go(mid, ear.mid, 30);
        go(treb, ear.treb, 30);
        T += dt * (play * 1.25f + .12f);
        wave = std::min(1.f, wave + dt / .65f);
        melt = std::min(1.f, melt + dt / .16f);
        go(hotCover, hv == Cover ? 1.f : 0.f, 14);
        // A drop falls, then stretches; and back, the other way round. Springs.
        for (int q = 0; q < 4; q++) {
            float h = dt / 4, pt = wanted || open > .12f ? 1.f : 0.f, ot = wanted && pop > .72f ? 1.f : 0.f;
            popV += (pt - pop) * 420 * h - popV * (pt > 0 ? 25.f : 38.f) * h;
            pop += popV * h;
            openV += (ot - open) * 190 * h - openV * (ot > 0 ? 21.f : 27.f) * h;
            open += openV * h;
        }
        if (pop < .012f && !wanted) pop = popV = 0, open = openV = 0;
        pop = std::clamp(pop, 0.f, 1.06f);
        open = std::clamp(open, 0.f, 1.015f);
        float sk = seeking ? float(seekTo) : s.dur > 0 ? float(position(s) / s.dur) : 0;

        CB c{{float(g.w), float(g.h), S, T},
             {float(M), float(M), float(g.cw), float(g.ch)},
             {float(v.left - cr.left), float(v.top - cr.top), float(v.right - cr.left), float(v.bottom - cr.top)},
             {melt, play, bass, g.artV ? 1.f : 0.f},
             {hots[0], hots[1], hots[2], hots[3]},
             {sk, px, py, in},
             {pop, open, hotCover, 1 - (1 - wave) * (1 - wave)}};
        c.beat[0] = bass; c.beat[1] = mid; c.beat[2] = treb; c.beat[3] = water.hit;
        water.put(c);
        c.style[0] = float(st);
        c.style[1] = styleLook[st][0];
        c.style[2] = styleLook[st][1];
        c.style[3] = styleLook[st][2];
        memcpy(c.a0, was.a, 16);
        memcpy(c.b0, was.b, 16);
        memcpy(c.a1, is.a, 16);
        memcpy(c.b1, is.b, 16);
        g.cx->UpdateSubresource(g.cb.Get(), 0, nullptr, &c, 0, 0);
        D3D11_VIEWPORT vp{0, 0, float(g.w), float(g.h), 0, 1};
        g.cx->RSSetViewports(1, &vp);
        g.cx->OMSetRenderTargets(1, g.rtv.GetAddressOf(), nullptr);
        g.cx->IASetInputLayout(nullptr);
        g.cx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        g.cx->VSSetShader(g.vs.Get(), nullptr, 0);
        g.cx->PSSetShader(g.ps.Get(), nullptr, 0);
        g.cx->PSSetConstantBuffers(0, 1, g.cb.GetAddressOf());
        g.cx->PSSetSamplers(0, 1, g.smp.GetAddressOf());
        ID3D11ShaderResourceView* sv[]{g.capV.Get(), g.uiV.Get(), g.artV.Get(), g.oldV.Get()};
        g.cx->PSSetShaderResources(0, 4, sv);
        g.cx->Draw(3, 0);
        ID3D11ShaderResourceView* nil[4]{};
        g.cx->PSSetShaderResources(0, 4, nil);
        g.cx->OMSetRenderTargets(0, nullptr, nullptr);
        if (shot.exchange(false)) savePng(g, L"shot.png");
        if (film > 0 && seconds(ticks() - filmed) >= 1 / 30.0) {
            filmed = ticks();
            wchar_t n[40];
            swprintf_s(n, L"film\\%04d.png", FILM - film--);
            savePng(g, n);
        }
        HR(g.sc->Present(0, 0)); // the newest frame wins, none wait in line
        if (drag && step) SetWindowPos(wnd, nullptr, r.left, r.top, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSENDCHANGING);
        if (drag) DwmFlush(); // picture and place change in one composition
        if (!wanted && pop <= 0) ShowWindowAsync(wnd, SW_HIDE);
    }
}

void renderThread() {
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
    while (run) {
        try {
            draw();
        } catch (const winrt::hresult_error& e) {
            wchar_t b[80];
            swprintf_s(b, L"Velo: %08X\n", unsigned(e.code()));
            OutputDebugStringW(b);
            Sleep(800);
        }
    }
}

// ---- the window -----------------------------------------------------------

Hit at(float x, float y) {
    auto in = [&](float cx, float cy, float r) { return std::hypot(x - cx, y - cy) <= r; };
    if (in(384, 54, 24)) return Play;
    if (in(338, 54, 18)) return Prev;
    if (in(430, 54, 18)) return Next;
    if (in(467, 54, 12)) return Close;
    if (x >= 96 && x <= 298 && y >= 66 && y <= 83) return Seek;
    if (x >= 25 && x <= 87 && y >= 23 && y <= 85) return Cover;
    if (x >= 452 && y >= 78 && std::hypot(x - 444, y - 54) <= 45) return Resize;
    return Body;
}

HWND big = nullptr;      // Spotifast's big window, when one was seen
bool bigWasDown = false; // and whether it was minimised
bool keyOn = false;
ULONGLONG calling = 0;   // since when we wait for it to come out of the tray
HWND leaving = nullptr;  // the big window we sent to the tray, till it is gone
std::wstring playerExe;  // where Spotifast runs from

std::wstring iniPath();
bool isPlayer(HWND h) {
    static DWORD known = 0;
    DWORD id = 0;
    if (!h || !GetWindowThreadProcessId(h, &id)) return false;
    if (id == known) return true;
    HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, id);
    if (!p) return false;
    wchar_t n[MAX_PATH];
    DWORD c = MAX_PATH;
    bool is = QueryFullProcessImageNameW(p, 0, n, &c) && !_wcsicmp(PathFindFileNameW(n), L"spotifast.exe");
    CloseHandle(p);
    if (is) {
        playerPid = known = id;
        if (playerExe != n) WritePrivateProfileStringW(L"pill", L"player", n, iniPath().c_str());
        playerExe = n;
    }
    return is;
}
// Its own mini player keeps its own Ctrl+M, which leads back to the big window.
bool isBig(HWND h) {
    WINDOWPLACEMENT p{sizeof p};
    if (!IsWindowVisible(h) || GetWindow(h, GW_OWNER) || !GetWindowPlacement(h, &p)) return false;
    auto& r = p.rcNormalPosition;
    return r.right - r.left >= 560 && r.bottom - r.top >= 360;
}
void findBig() {
    if (big && IsWindow(big) && isBig(big)) return;
    big = nullptr;
    EnumWindows([](HWND h, LPARAM) -> BOOL {
        if (h == leaving || !isBig(h) || !isPlayer(h)) return TRUE;
        big = h;
        return FALSE;
    }, 0);
    bigWasDown = big && IsIconic(big);
}
void showPill() {
    wanted = true;
    ShowWindow(wnd, SW_SHOWNOACTIVATE);
    SetEvent(showEv);
}
void hidePill() {
    wanted = false;
    over = false;
    hover = None;
}
HWND playerTray() { // others use the same tray library, so ask whose it is
    HWND h = nullptr;
    while ((h = FindWindowExW(nullptr, h, L"tray_icon_app", nullptr))) if (isPlayer(h)) return h;
    return nullptr;
}
// Whether closing its window leaves Spotifast playing in the tray. Asked of its
// own settings each time: if not, or if they cannot be read, we only minimise.
bool livesInTray() {
    if (!playerTray() || playerExe.empty()) return false;
    std::wstring p = playerExe.substr(0, playerExe.find_last_of(L'\\')) + L"\\spotifast-data\\config\\settings.json";
    FILE* f = nullptr;
    if (_wfopen_s(&f, p.c_str(), L"rb")) return false;
    std::string t(1 << 16, 0);
    t.resize(fread(t.data(), 1, t.size(), f));
    fclose(f);
    return t.find("\"keep_playing_in_background\": true") != t.npos;
}
// Windows lets only the program that had the last input move the focus. An
// empty mouse move makes that us; it is asked for right after a key or a click.
void bringForward(HWND h) {
    INPUT i{INPUT_MOUSE};
    i.mi.dwFlags = MOUSEEVENTF_MOVE;
    SendInput(1, &i, sizeof i);
    SetForegroundWindow(h);
}
// The big player (our embedded media player) and the compact pill are one
// player in two sizes. Opening the big one hides the pill; folding it away or
// minimizing it brings the pill back.
void openPlayer() {
    lastSourcePlayer = true;
    if (playerOpen()) {
        bringForward(playerHwnd());
        hidePill();
    }
}
void save();

void onPlayerCollapseRequest() {
    playerCollapse();
    // Remember where the pill is so it reopens exactly there next time.
    save();
    showPill();
    bringForward(wnd);
}
void onPlayerStateChanged() {
    PlaybackSnapshot ps = playerSnapshot();
    playerOn = ps.playing;
    if (ps.playing) lastSourcePlayer = true;
}
ULONGLONG insist = 0; // till when the big window is to be in front
void toBig() {
    if (playerExpanded()) playerCollapse();
    findBig();
    bool running = playerTray();
    AllowSetForegroundWindow(ASFW_ANY);
    if (big) {
        if (IsIconic(big)) ShowWindowAsync(big, SW_RESTORE);
        SetForegroundWindow(big);
        bigWasDown = false;
    } else if (!playerExe.empty()) { // in the tray, or not running at all
        calling = GetTickCount64();
        ShellExecuteW(nullptr, L"open", playerExe.c_str(), running ? L"show" : nullptr, nullptr, SW_SHOWNORMAL);
        return; // the pill stays till the window is there, see watch()
    } else {
        return;
    }
    hidePill();
}
void toPill() {
    if (livesInTray()) {
        leaving = big;
        PostMessageW(big, WM_CLOSE, 0, 0);
        big = nullptr;
        bigWasDown = false;
    } else {
        ShowWindowAsync(big, SW_MINIMIZE);
        bigWasDown = true;
    }
    showPill();
    SetForegroundWindow(wnd);
}
HWND playerTray();
// Ctrl+M is ours only while Spotifast, the big player or the pill is in use; other programs keep theirs.
void watch() {
    static int beat = 0;
    static bool playerWasDown = false;
    if (++beat % 14 == 0) playerTray();
    if (leaving && !IsWindow(leaving)) { // as it goes, Windows hands the focus to a neighbour
        leaving = nullptr;
        if (wanted) bringForward(wnd);
    }
    HWND f = GetForegroundWindow();
    // The big player and the compact pill trade places: minimize the player (or
    // fold it with Pill / Ctrl+M) and the pill takes over; restore it from the
    // taskbar and the pill steps aside again.
    HWND pw = playerHwnd();
    bool pOpen = pw && IsWindowVisible(pw);
    bool pDown = pOpen && IsIconic(pw);
    if (pOpen) {
        if (pDown && !playerWasDown) showPill();
        else if (!pDown && playerWasDown && wanted) hidePill();
    }
    playerWasDown = pDown;
    bool atPlayer = pOpen && !pDown && f == pw;
    bool atBig = f && f != wnd && f != leaving && f != pw && isPlayer(f) && isBig(f);
    if (atBig) big = f;
    bool want = atBig || atPlayer || (wanted && (f == wnd || over));
    if (want && !keyOn) keyOn = RegisterHotKey(wnd, 1, MOD_CONTROL | MOD_NOREPEAT, 'M');
    if (!want && keyOn) { UnregisterHotKey(wnd, 1); keyOn = false; }
    if (big && IsWindow(big)) {
        if (insist) {
            if (f == big || GetTickCount64() > insist) insist = 0;
            else bringForward(big);
        }
        bool down = IsIconic(big);
        if (bigWasDown && !down && wanted) hidePill(); // brought back from the taskbar
        bigWasDown = down;
    } else if (static int turn = 0; ++turn % 2 || calling) { // none: one may come out of the tray
        big = nullptr;
        findBig();
        if (big && !bigWasDown) {
            if (calling) { insist = GetTickCount64() + 1500; bringForward(big); }
            if (wanted) hidePill();
        }
        if (big || GetTickCount64() - calling > 6000) calling = 0;
    }
}

std::wstring iniPath() {
    wchar_t p[MAX_PATH];
    GetModuleFileNameW(nullptr, p, MAX_PATH);
    PathRenameExtensionW(p, L".ini");
    return p;
}
void save() {
    RECT r;
    GetWindowRect(wnd, &r);
    auto p = iniPath();
    WritePrivateProfileStringW(L"pill", L"x", std::to_wstring(r.left).c_str(), p.c_str());
    WritePrivateProfileStringW(L"pill", L"y", std::to_wstring(r.top).c_str(), p.c_str());
    WritePrivateProfileStringW(L"pill", L"top", GetWindowLongW(wnd, GWL_EXSTYLE) & WS_EX_TOPMOST ? L"1" : L"0", p.c_str());
    WritePrivateProfileStringW(L"pill", L"scale", std::to_wstring(std::lround(zoom.load() * 100)).c_str(), p.c_str());
    WritePrivateProfileStringW(L"pill", L"style", std::to_wstring(style.load()).c_str(), p.c_str());
}

LRESULT CALLBACK proc(HWND h, UINT m, WPARAM w, LPARAM l) {
    static int down = None;
    float x = GET_X_LPARAM(l) / pixScale(), y = GET_Y_LPARAM(l) / pixScale();
    auto frac = [&] { return std::clamp((x - 102) / 190, 0.f, 1.f); };
    switch (m) {
    case WM_MOUSEMOVE: {
        mx = x;
        my = y;
        if (!over) {
            over = true;
            TRACKMOUSEEVENT t{sizeof t, TME_LEAVE, h, 0};
            TrackMouseEvent(&t);
        }
        if (resizeDrag) {
            POINT p;
            GetCursorPos(&p);
            float fx = 1.f + float(p.x - resizeCursorStart.x) / float(resizeWStart);
            float fy = 1.f + float(p.y - resizeCursorStart.y) / float(resizeHStart);
            float nz = std::clamp(zoomStart * 0.5f * (fx + fy), 0.65f, 2.5f);
            zoom = nz;
            int nw = int(W * baseS * nz + .5f), nh = int(H * baseS * nz + .5f);
            RECT wr;
            GetWindowRect(h, &wr);
            if (nw != wr.right - wr.left || nh != wr.bottom - wr.top)
                SetWindowPos(h, nullptr, 0, 0, nw, nh, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
            SetCursor(LoadCursorW(nullptr, IDC_SIZENWSE));
            return 0;
        }
        if (dragging) {
            // the drawing thread moves the window, together with its picture
        } else if (seeking) {
            seekTo = frac();
        } else {
            hover = at(x, y);
        }
        int hv = hover;
        SetCursor(LoadCursorW(nullptr, hv == Resize ? IDC_SIZENWSE : !dragging && hv != Body && hv != None ? IDC_HAND : IDC_ARROW));
        return 0;
    }
    case WM_MOUSELEAVE:
        over = false;
        hover = None;
        return 0;
    case WM_LBUTTONDOWN:
        SetCapture(h);
        down = at(x, y);
        if (down == Resize) {
            resizeDrag = true;
            zoomStart = zoom.load();
            GetCursorPos(&resizeCursorStart);
            RECT wr;
            GetWindowRect(h, &wr);
            resizeWStart = wr.right - wr.left;
            resizeHStart = wr.bottom - wr.top;
            return 0;
        }
        if (down == Body) { grabX = GET_X_LPARAM(l); grabY = GET_Y_LPARAM(l); dragging = true; }
        if (down == Seek) { seekTo = frac(); seeking = true; }
        return 0;
    case WM_LBUTTONUP: {
        int was = down;
        down = None;
        ReleaseCapture();
        if (resizeDrag) { resizeDrag = false; SetCursor(LoadCursorW(nullptr, IDC_SIZENWSE)); SetTimer(h, 2, 60, nullptr); return 0; }
        if (dragging) { dragging = false; SetTimer(h, 2, 60, nullptr); return 0; }
        if (seeking) {
            seeking = false;
            uiSeek(frac());
            return 0;
        }
        if (at(x, y) != was) return 0;
        if (was == Play) uiTogglePlay();
        if (was == Prev) uiStep(-1);
        if (was == Next) uiStep(1);
        if (was == Cover) openPlayer();
        if (was == Close) hidePill();
        return 0;
    }
    case WM_RBUTTONUP: {
        HMENU k = CreatePopupMenu();
        bool top = GetWindowLongW(h, GWL_EXSTYLE) & WS_EX_TOPMOST;
        AppendMenuW(k, top ? MF_CHECKED : 0, 1, say(L"Always on top", L"Поверх всех окон"));
        HMENU sm = CreatePopupMenu();
        int curStyle = std::clamp(style.load(), 0, int(StyleCount) - 1);
        for (int i = 0; i < StyleCount; i++)
            AppendMenuW(sm, i == curStyle ? MF_CHECKED : 0, 10 + i, say(styleNamesEn[i], styleNamesRu[i]));
        AppendMenuW(k, MF_POPUP, reinterpret_cast<UINT_PTR>(sm), say(L"Style", L"Стиль"));
        AppendMenuW(k, 0, 5, say(L"Reset size", L"Сбросить размер"));
        AppendMenuW(k, 0, 6, say(L"Open player\tCtrl+M", L"Открыть плеер\tCtrl+M"));
        if (big || !playerExe.empty() || playerTray())
            AppendMenuW(k, 0, 2, say(L"Open Spotifast", L"Открыть Spotifast"));
        AppendMenuW(k, MF_SEPARATOR, 0, nullptr);
        AppendMenuW(k, 0, 4, say(L"Hide", L"Спрятать"));
        AppendMenuW(k, 0, 3, say(L"Quit", L"Выйти совсем"));
        POINT p;
        GetCursorPos(&p);
        SetForegroundWindow(h);
        int c = TrackPopupMenu(k, TPM_RETURNCMD | TPM_RIGHTBUTTON, p.x, p.y, 0, h, nullptr);
        DestroyMenu(k);
        if (c == 1) { SetWindowPos(h, top ? HWND_NOTOPMOST : HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE); save(); }
        if (c == 2) toBig();
        if (c == 6) openPlayer();
        if (c == 4) hidePill();
        if (c == 3) DestroyWindow(h);
        if (c == 5) {
            zoom = 1.f;
            int nw = int(W * baseS + .5f), nh = int(H * baseS + .5f);
            SetWindowPos(h, nullptr, 0, 0, nw, nh, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
            save();
        }
        if (c >= 10 && c < 10 + StyleCount) { style = c - 10; save(); }
        return 0;
    }
    case WM_MOUSEACTIVATE: return MA_NOACTIVATE;
    case WM_SHOT: shot = true; return 0;
    case WM_SHOWPILL: showPill(); return 0;
    case WM_SHOWPLAYER: openPlayer(); return 0;
    case WM_CLOSE: hidePill(); return 0; // Alt+F4
    case WM_LEAVE: DestroyWindow(h); return 0;
    case WM_TRACE: trace = 800; return 0;
    case WM_TIMER:
        if (w == 1) watch();
        if (w == 2) { KillTimer(h, 2); save(); }
        return 0;
    case WM_HOTKEY: {
        HWND f = GetForegroundWindow();
        HWND pw = playerHwnd();
        if (f && f != h && f != pw && isPlayer(f) && isBig(f)) { big = f; toPill(); }
        else if (pw && f == pw && !IsIconic(pw)) onPlayerCollapseRequest();
        else openPlayer();
        return 0;
    }
    case WM_KEYDOWN:
        if (l & (1 << 30)) return 0; // held down
        if (w == VK_SPACE) uiTogglePlay();
        if (w == VK_LEFT) uiStep(-1);
        if (w == VK_RIGHT) uiStep(1);
        if (w == VK_ESCAPE) hidePill();
        return 0;
    case WM_DESTROY:
        run = false;
        SetEvent(wake);
        SetEvent(showEv);
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(h, m, w, l);
}

void demoThread() {
    std::vector<std::wstring> covers;
    for (size_t a = 0; a < demo.size();) {
        size_t b = std::min(demo.find(L'|', a), demo.size());
        covers.push_back(demo.substr(a, b - a));
        a = b + 1;
    }
    int shown = -1;
    LONGLONG t0 = ticks();
    double beatAt = 0;
    while (run) {
        double t = seconds(ticks() - t0);
        int k = int(t / 3.1) % int(covers.size());
        if (k != shown) {
            shown = k;
            std::vector<uint8_t> art;
            FILE* f = nullptr;
            if (!_wfopen_s(&f, covers[k].c_str(), L"rb")) {
                art.resize(8u << 20);
                art.resize(fread(art.data(), 1, art.size(), f));
                fclose(f);
            }
            wchar_t name[MAX_PATH];
            wcscpy_s(name, PathFindFileNameW(covers[k].c_str()));
            PathRemoveExtensionW(name);
            std::lock_guard l(mu);
            song.title = name;
            song.artist = L"Velo";
            song.any = song.playing = true;
            song.dur = 190;
            song.pos = 30 + k * 41;
            song.at = ticks();
            song.art = std::move(art);
            song.artNo++;
        }
        if (t > 2.2 && !filmed) { filmed = ticks(); film = FILM; }
        if (t - beatAt > .5) { beatAt = t; ear.force = int(t * 2) % 4 == 0 ? .95f : .6f; ear.beats++; }
        double b = t - beatAt;
        ear.bass = float(std::exp(-b * 6));
        ear.mid = float(.45 + .4 * std::sin(t * 3.1) * std::sin(t * 1.3));
        ear.treb = float(std::exp(-std::fmod(t, .25) * 14));
        Sleep(8);
    }
}

int WINAPI wWinMain(HINSTANCE hi, HINSTANCE, PWSTR cmd, int) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if (auto d = wcsstr(cmd, L"--demo ")) {
        demo = d + 7;
        std::erase(demo, L'"');
    }
    bool startPlayer = wcsstr(cmd, L"--player") != nullptr; // open straight as the big player
    if (HWND o = FindWindowW(L"Velo", nullptr)) {
        if (wcsstr(cmd, L"--shot")) PostMessageW(o, WM_SHOT, 0, 0);
        if (wcsstr(cmd, L"--trace")) PostMessageW(o, WM_TRACE, 0, 0);
        if (wcsstr(cmd, L"--quit")) PostMessageW(o, WM_LEAVE, 0, 0);
        if (startPlayer) PostMessageW(o, WM_SHOWPLAYER, 0, 0);
        else if (!wcsstr(cmd, L"--")) PostMessageW(o, WM_SHOWPILL, 0, 0);
        return 0;
    }
    if (wcsstr(cmd, L"--shot") || wcsstr(cmd, L"--quit")) return 0;
    wanted = !wcsstr(cmd, L"--hidden") && !startPlayer; // waits for Ctrl+M in Spotifast
    winrt::init_apartment(winrt::apartment_type::single_threaded);
    wake = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    showEv = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    WNDCLASSEXW c{sizeof c};
    c.lpfnWndProc = proc;
    c.hInstance = hi;
    c.lpszClassName = L"Velo";
    c.hIcon = LoadIconW(hi, MAKEINTRESOURCEW(1));
    RegisterClassExW(&c);
    auto ini = iniPath();
    baseS = GetDpiForSystem() / 96.f;
    zoom = std::clamp(int(GetPrivateProfileIntW(L"pill", L"scale", 72, ini.c_str())), 65, 250) / 100.f;
    style = std::clamp(int(GetPrivateProfileIntW(L"pill", L"style", 0, ini.c_str())), 0, int(StyleCount) - 1);
    float S0 = pixScale();
    int w = int(W * S0 + .5f), h = int(H * S0 + .5f), mid = (GetSystemMetrics(SM_CXSCREEN) - w) / 2;
    int x = int(GetPrivateProfileIntW(L"pill", L"x", 20, ini.c_str())), y = int(GetPrivateProfileIntW(L"pill", L"y", GetSystemMetrics(SM_CYSCREEN) - h - 20, ini.c_str()));
    bool top = GetPrivateProfileIntW(L"pill", L"top", 1, ini.c_str());
    RECT want{x + 60, y + 30, x + w - 60, y + h - 30};
    if (!MonitorFromRect(&want, MONITOR_DEFAULTTONULL)) { x = 20; y = GetSystemMetrics(SM_CYSCREEN) - h - 20; }
    wnd = CreateWindowExW(WS_EX_NOREDIRECTIONBITMAP | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | (top ? WS_EX_TOPMOST : 0), L"Velo", L"Velo", WS_POPUP, x, y, w, h, nullptr, nullptr, hi, nullptr);
    if (!wnd) return 1;
    if (!SetWindowDisplayAffinity(wnd, WDA_EXCLUDEFROMCAPTURE)) {
        MessageBoxW(nullptr, say(L"Windows would not leave this window out of screen captures, and the glass would only see itself. Windows 10 version 2004 or newer is needed.", L"Винда не дала спрятать таблетку от захвата экрана, стекло увидело бы само себя. Нужна Windows 10 версии 2004 или новее."), L"Velo", MB_ICONERROR);
        return 1;
    }
    wchar_t exe[MAX_PATH]{};
    GetPrivateProfileStringW(L"pill", L"player", L"", exe, MAX_PATH, ini.c_str());
    if (GetFileAttributesW(exe) != INVALID_FILE_ATTRIBUTES && !_wcsicmp(PathFindFileNameW(exe), L"spotifast.exe")) playerExe = exe;
    playerInit(hi);
    if (wanted) ShowWindow(wnd, SW_SHOWNOACTIVATE);
    findBig();
    playerTray();
    SetTimer(wnd, 1, 150, nullptr);
    std::thread a(demo.empty() ? mediaThread : demoThread), b(renderThread), e;
    if (demo.empty()) e = std::thread(hearingThread);
    if (startPlayer) openPlayer();
    MSG m;
    while (GetMessageW(&m, nullptr, 0, 0) > 0) {
        TranslateMessage(&m);
        DispatchMessageW(&m);
    }
    run = false;
    SetEvent(wake);
    SetEvent(showEv);
    playerShutdown();
    a.join();
    b.join();
    if (e.joinable()) e.join();
    return 0;
}
