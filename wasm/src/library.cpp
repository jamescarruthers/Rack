// Replaces src/library.cpp for the wasm build: the VCV Library (login, plugin sync, app update check)
// needs network access, which the browser build does not have. Everything is a no-op.
// The Library menu and the Help menu's update items are hidden under ARCH_WASM in src/app/MenuBar.cpp.
#include <library.hpp>


namespace rack {
namespace library {


void init() {
}

void destroy() {
}

void checkAppUpdate() {
}

bool isAppUpdateAvailable() {
	return false;
}

bool isLoggedIn() {
	return false;
}

void logIn(std::string email, std::string password) {
	loginStatus = "Not available in the browser version";
}

void logOut() {
}

void checkUpdates() {
}

bool hasUpdates() {
	return false;
}

void syncUpdate(std::string slug) {
}

void syncUpdates() {
}


std::string appVersion;
std::string appDownloadUrl;
std::string appChangelogUrl;

std::string loginStatus;
std::map<std::string, UpdateInfo> updateInfos;
std::string updateStatus;
std::string updateSlug;
float updateProgress = 0.f;
bool isSyncing = false;
bool restartRequested = false;
bool refreshRequested = false;


} // namespace library
} // namespace rack
