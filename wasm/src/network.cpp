// Replaces src/network.cpp for the wasm build: no curl/OpenSSL in the browser.
// The Library (login, plugin downloads, update checks) is not available, so requests fail.
#include <network.hpp>
#include <string.hpp>


namespace rack {
namespace network {


void init() {
}


void destroy() {
}


json_t* requestJson(Method method, const std::string& url, json_t* dataJ, const CookieMap& cookies) {
	WARN("Network requests are not supported in the browser build: %s", url.c_str());
	return NULL;
}


bool requestDownload(const std::string& url, const std::string& filename, float* progress, const CookieMap& cookies) {
	WARN("Network downloads are not supported in the browser build: %s", url.c_str());
	return false;
}


std::string encodeUrl(const std::string& s) {
	// Same result as curl_easy_escape(): everything but RFC 3986 unreserved characters is percent-encoded
	std::string out;
	for (unsigned char c : s) {
		if (std::isalnum(c) || c == '-' || c == '.' || c == '_' || c == '~')
			out += c;
		else
			out += string::f("%%%02X", c);
	}
	return out;
}


std::string urlPath(const std::string& url) {
	// Path component of an absolute URL: after "scheme://authority", before "?" or "#"
	size_t schemeEnd = url.find("://");
	if (schemeEnd == std::string::npos)
		return "";
	size_t pathBegin = url.find('/', schemeEnd + 3);
	if (pathBegin == std::string::npos)
		return "/";
	size_t pathEnd = url.find_first_of("?#", pathBegin);
	return url.substr(pathBegin, pathEnd == std::string::npos ? std::string::npos : pathEnd - pathBegin);
}


} // namespace network
} // namespace rack
