// whisper-cli --serve: one whisper-cli that keeps its model loaded and reads one request after another.
//
// build-whisper.mjs copies this file beside examples/cli/cli.cpp and patches cli.cpp to use it. Started with
// `--serve` and the options that stay the same for every reading (-m, -t, -np, -ojf), whisper-cli loads the model once
// and reads one JSON request per line on stdin:
//
//   {"id":1,"wav":"a.wav","out":"a","language":"auto","prompt":"","max_context":0,"progress":true}
//
// Each request is read as `whisper-cli … -f wav -of out -l language [--prompt prompt] [-mc max_context] [-pp]` would
// read it, in a fresh whisper_state, so no reading depends on the ones before it. Once out.json is written and closed,
// the line `scarlet-whisper-end <id>` goes to stderr, after everything else written there for that request, and
// `{"id":1,"ok":true,"stderr_end":true}` to stdout. A request that fails is answered with "ok":false and an "error",
// and whisper-cli exits. It also exits at the end of stdin.
#pragma once

#include "../json.hpp"

#include <cstdio>
#include <exception>
#include <iostream>
#include <string>

struct whisper_context;

// Added to src/whisper.cpp by build-whisper.mjs: replaces the context's state with a newly initialized one.
extern "C" int whisper_scarlet_reset_state(struct whisper_context * ctx, bool dictation);

struct scarlet_request {
    long long   id          = -1;
    std::string wav;
    std::string out;
    std::string language    = "auto";
    std::string prompt;
    int         max_context = -1;
    bool        progress    = false;
    bool        dictation   = false;
};

// The next request on stdin. False at the end of stdin, or on a line that isn't a request (which says so on stderr).
static bool scarlet_next_request(scarlet_request & request) {
    std::string line;
    while (std::getline(std::cin, line)) {
        if (!line.empty() && line.back() == '\r') {
            line.pop_back();
        }
        if (line.find_first_not_of(" \t") == std::string::npos) {
            continue;
        }
        try {
            const auto json = nlohmann::json::parse(line);
            scarlet_request next;
            next.id          = json.at("id").get<long long>();
            next.wav         = json.at("wav").get<std::string>();
            next.out         = json.at("out").get<std::string>();
            next.language    = json.value("language", std::string("auto"));
            next.prompt      = json.value("prompt", std::string());
            next.max_context = json.value("max_context", -1);
            next.progress    = json.value("progress", false);
            next.dictation   = json.value("dictation", false);
            request = next;
            return true;
        } catch (const std::exception & e) {
            fprintf(stderr, "error: unreadable request: %s\n", e.what());
            return false;
        }
    }
    return false;
}

// Ends a request: the marker on stderr, then the reply on stdout. An empty error means the reading succeeded.
static void scarlet_reply(long long id, const std::string & error) {
    fprintf(stderr, "scarlet-whisper-end %lld\n", id);
    fflush(stderr);
    nlohmann::json reply = { { "id", id }, { "ok", error.empty() }, { "stderr_end", true } };
    if (!error.empty()) {
        reply["error"] = error;
    }
    const std::string text = reply.dump(-1, ' ', false, nlohmann::json::error_handler_t::replace);
    fprintf(stdout, "%s\n", text.c_str());
    fflush(stdout);
}
