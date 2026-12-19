// Velo's large form: a WebView2 window that hosts the web media player
// (player/) and talks to the compact pill in both directions.
#pragma once
#include <windows.h>
#include <string>

// What the player page last told us about its video. Thread-safe snapshot.
struct PlaybackSnapshot {
    std::wstring title;
    bool ready = false;      // the page has talked to us
    bool hasMedia = false;
    bool playing = false;
    bool muted = false;
    double pos = 0.0;        // seconds, sampled at `at`
    double dur = 0.0;
    double at = 0.0;         // playerMonoNow() when pos was sampled
    bool fullscreen = false;
    std::wstring thumbnail;  // data URL of the current video frame, if any
};

// pill.cpp -> player.cpp (all on the UI thread unless noted)
void playerInit(HINSTANCE hi);
bool playerOpen();           // create / restore and focus the big window
void playerCollapse();       // leave fullscreen and minimize to the compact pill
void playerShutdown();       // destroy the window and the WebView2 controller
bool playerCreated();
bool playerExpanded();       // visible and not minimized
HWND playerHwnd();
bool playerFullscreen();
void playerSetFullscreen(bool on);
void playerSendJson(const std::wstring& json);
void playerSendCommand(const wchar_t* name);
void playerSendSeekBy(int deltaSeconds);
void playerSeekTo(double seconds);
void playerSetPlaying(bool playing);

// safe from any thread
PlaybackSnapshot playerSnapshot();
double playerMonoNow();

// player.cpp -> pill.cpp (implemented in pill.cpp, UI thread)
void onPlayerCollapseRequest();  // page asked for the pill, or the big window was closed
void onPlayerStateChanged();     // video state changed (mirror playing state for the ears)
