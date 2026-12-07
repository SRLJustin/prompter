// prompter-mcp: Prompter's built-in MCP server over stdio, for macOS.
//
// The same job as `Prompter --mcp` (electron/mcp-stdio.js), without starting the Electron app: on
// macOS every process started from Prompter.app is born a regular app, and the Dock showed a
// Prompter icon for each chat turn's bridge until it hid itself. This is a plain command-line
// program inside the bundle (Contents/Resources/prompter-mcp), so it never has a Dock icon.
//
// It copies newline-delimited JSON-RPC between stdin/stdout and the app's MCP socket
// (src/server/mcp/socket.js): connect, send {"prompter-auth": token}, expect {"prompter-auth":"ok"},
// then relay lines. The endpoint is PROMPTER_MCP_SOCKET + PROMPTER_MCP_TOKEN (a chat turn's grant),
// else <data dir>/mcp-endpoint.json (MCP clients outside Prompter). Like the Electron bridge:
//   - it connects on the first request, and again after the app closed the connection; a
//     connection that was there and is gone (Prompter restarting, e.g. for an update) is retried
//     for 30 s before the request fails;
//   - requests that cannot be sent, or that were sent and are unanswered when the connection
//     closes, get a JSON-RPC error (-32000) instead of hanging;
//   - when stdin ends it waits for the answers still due (at most 30 s), then exits.
//
// Build: cc -O2 -Wall -o prompter-mcp native/mcp-relay.c (forge.config.js does, per arch).

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define NOT_RUNNING -32000
#define RECONNECT_MS 30000
#define DRAIN_MS 30000
#define MAX_LINE (64 * 1024 * 1024)
#define MAX_INFLIGHT 4096

static char *sock_path, *token;
static int conn = -1, was_connected = 0;
static char *inflight[MAX_INFLIGHT]; // raw JSON id tokens sent and not answered
static int n_inflight = 0;

static long long now_ms(void) { struct timeval tv; gettimeofday(&tv, NULL); return (long long)tv.tv_sec * 1000 + tv.tv_usec / 1000; }
static void logf_(const char *fmt, ...) { va_list a; va_start(a, fmt); fputs("[prompter-mcp] ", stderr); vfprintf(stderr, fmt, a); fputc('\n', stderr); va_end(a); }

static int write_all(int fd, const char *p, size_t n) {
  while (n) { ssize_t w = write(fd, p, n); if (w < 0) { if (errno == EINTR) continue; return -1; } p += w; n -= (size_t)w; }
  return 0;
}
static void out_line(const char *s, size_t n) { if (write_all(1, s, n) < 0 || write_all(1, "\n", 1) < 0) exit(0); }

// ---- minimal JSON scanning: the top-level "id" (raw token) and whether there is a "method"
static const char *skip_string(const char *p, const char *end) { // p at the opening quote
  for (p++; p < end; p++) { if (*p == '\\') { p++; continue; } if (*p == '"') return p + 1; }
  return end;
}
static const char *skip_value(const char *p, const char *end) {
  while (p < end && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
  if (p >= end) return end;
  if (*p == '"') return skip_string(p, end);
  if (*p == '{' || *p == '[') {
    int depth = 0;
    for (; p < end; p++) {
      if (*p == '"') { p = skip_string(p, end) - 1; continue; }
      if (*p == '{' || *p == '[') depth++;
      else if ((*p == '}' || *p == ']') && --depth == 0) return p + 1;
    }
    return end;
  }
  while (p < end && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\n' && *p != '\r' && *p != '\t') p++;
  return p;
}
// For a top-level object: copies its "id" token into id (or "" when there is none) and returns
// whether it has a "method". Returns -1 for anything that is not an object (batches included).
static int scan_message(const char *s, size_t n, char *id, size_t idcap) {
  const char *p = s, *end = s + n;
  id[0] = 0;
  while (p < end && (*p == ' ' || *p == '\t' || *p == '\r')) p++;
  if (p >= end || *p != '{') return -1;
  int has_method = 0;
  p++;
  while (p < end) {
    while (p < end && (*p == ' ' || *p == ',' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
    if (p >= end || *p == '}') break;
    if (*p != '"') return has_method;
    const char *k = p + 1, *ke = skip_string(p, end) - 1;
    p = ke + 1;
    while (p < end && (*p == ' ' || *p == ':')) p++;
    const char *v = p, *ve = skip_value(p, end);
    size_t kl = (size_t)(ke - k);
    if (kl == 2 && !memcmp(k, "id", 2) && (size_t)(ve - v) < idcap) { memcpy(id, v, (size_t)(ve - v)); id[ve - v] = 0; if (!strcmp(id, "null")) id[0] = 0; }
    else if (kl == 6 && !memcmp(k, "method", 6)) has_method = 1;
    p = ve;
  }
  return has_method;
}

static void inflight_add(const char *id) { if (*id && n_inflight < MAX_INFLIGHT) inflight[n_inflight++] = strdup(id); }
static void inflight_del(const char *id) {
  for (int i = 0; i < n_inflight; i++) if (!strcmp(inflight[i], id)) { free(inflight[i]); inflight[i] = inflight[--n_inflight]; return; }
}
static void fail_id(const char *id, const char *msg) {
  char buf[1024];
  int n = snprintf(buf, sizeof buf, "{\"jsonrpc\":\"2.0\",\"id\":%s,\"error\":{\"code\":%d,\"message\":\"%s\"}}", id, NOT_RUNNING, msg);
  if (n > 0) out_line(buf, (size_t)(n < (int)sizeof buf ? n : (int)sizeof buf - 1));
}
static void fail_inflight(const char *msg) { for (int i = 0; i < n_inflight; i++) { fail_id(inflight[i], msg); free(inflight[i]); } n_inflight = 0; }

// ---- endpoint: the turn's grant, else the running app's endpoint file
static char *json_string_field(const char *json, const char *key) { // "key": "value" (no escapes in our values)
  char pat[64]; snprintf(pat, sizeof pat, "\"%s\"", key);
  const char *p = strstr(json, pat); if (!p) return NULL;
  p = strchr(p + strlen(pat), ':'); if (!p) return NULL;
  p = strchr(p, '"'); if (!p) return NULL;
  const char *e = strchr(p + 1, '"'); if (!e) return NULL;
  char *v = malloc((size_t)(e - p)); memcpy(v, p + 1, (size_t)(e - p - 1)); v[e - p - 1] = 0;
  return v;
}
static int resolve_endpoint(void) {
  free(sock_path); free(token); sock_path = token = NULL;
  const char *s = getenv("PROMPTER_MCP_SOCKET"), *t = getenv("PROMPTER_MCP_TOKEN");
  if (s && *s && t && *t) { sock_path = strdup(s); token = strdup(t); return 0; }
  char file[2048];
  const char *dd = getenv("PROMPTER_DATA_DIR"), *home = getenv("HOME");
  if (dd && *dd) snprintf(file, sizeof file, "%s/mcp-endpoint.json", dd);
  else if (home) snprintf(file, sizeof file, "%s/Library/Application Support/Prompter/mcp-endpoint.json", home);
  else return -1;
  FILE *f = fopen(file, "r"); if (!f) return -1;
  char buf[8192]; size_t n = fread(buf, 1, sizeof buf - 1, f); fclose(f); buf[n] = 0;
  sock_path = json_string_field(buf, "socket"); token = json_string_field(buf, "token");
  return sock_path && token ? 0 : -1;
}

// ---- the socket
static char *rbuf = NULL; static size_t rlen = 0, rcap = 0; // bytes from the app not yet a whole line

static int try_connect(const char **err) {
  if (resolve_endpoint() < 0) { *err = "Prompter is not running (no MCP endpoint found). Start Prompter, or turn on its built-in tools in Settings."; return -1; }
  int fd = socket(AF_UNIX, SOCK_STREAM, 0); if (fd < 0) { *err = "Could not reach Prompter."; return -1; }
  struct sockaddr_un a; memset(&a, 0, sizeof a); a.sun_family = AF_UNIX;
  strncpy(a.sun_path, sock_path, sizeof a.sun_path - 1);
  if (connect(fd, (struct sockaddr *)&a, sizeof a) < 0) { int e = errno; close(fd); *err = (e == ENOENT || e == ECONNREFUSED) ? "Prompter is not running. Start Prompter and try again." : "Could not reach Prompter."; return (e == ENOENT || e == ECONNREFUSED) ? -2 : -1; }
  char auth[4096]; int n = snprintf(auth, sizeof auth, "{\"prompter-auth\":\"%s\"}\n", token);
  if (write_all(fd, auth, (size_t)n) < 0) { close(fd); *err = "Could not reach Prompter."; return -1; }
  // The answer to the auth line, within 5 s.
  char line[1024]; size_t ll = 0; long long until = now_ms() + 5000;
  for (;;) {
    struct pollfd p = { fd, POLLIN, 0 };
    int r = poll(&p, 1, (int)(until - now_ms() > 0 ? until - now_ms() : 0));
    if (r <= 0) { close(fd); *err = "Prompter did not answer."; return -1; }
    char c; ssize_t g = read(fd, &c, 1);
    if (g <= 0) { close(fd); *err = "Prompter closed the connection."; return -1; }
    if (c == '\n') break;
    if (ll < sizeof line - 1) line[ll++] = c;
  }
  line[ll] = 0;
  if (!strstr(line, "\"prompter-auth\"") || !strstr(line, "\"ok\"")) { close(fd); *err = "Prompter refused this connection (unauthorized)."; return -1; }
  return fd;
}
// Connect (again). After a connection that was there, keep trying while Prompter restarts.
static int ensure_conn(const char **err) {
  if (conn >= 0) return 0;
  long long until = now_ms() + (was_connected ? RECONNECT_MS : 0);
  for (;;) {
    int r = try_connect(err);
    if (r >= 0) { conn = r; was_connected = 1; rlen = 0; return 0; }
    if (r != -2 || now_ms() >= until) return -1;
    usleep(500 * 1000);
  }
}
static void drop_conn(void) {
  if (conn < 0) return;
  close(conn); conn = -1; rlen = 0;
  fail_inflight("Prompter closed the connection (it may have quit or restarted); try again.");
}
// Lines from the app go to stdout; their ids are answered.
static void read_conn(void) {
  if (rcap - rlen < 65536) { size_t nc = rcap ? rcap * 2 : 131072; char *nb = realloc(rbuf, nc); if (!nb) exit(1); rbuf = nb; rcap = nc; }
  ssize_t g = read(conn, rbuf + rlen, rcap - rlen);
  if (g <= 0) { if (g < 0 && errno == EINTR) return; drop_conn(); return; }
  rlen += (size_t)g;
  size_t start = 0;
  for (size_t i = 0; i < rlen; i++) if (rbuf[i] == '\n') {
    char id[256]; size_t n = i - start;
    if (scan_message(rbuf + start, n, id, sizeof id) >= 0 && *id) inflight_del(id);
    out_line(rbuf + start, n);
    start = i + 1;
  }
  memmove(rbuf, rbuf + start, rlen - start); rlen -= start;
  if (rlen > MAX_LINE) { logf_("a line from Prompter is too long"); drop_conn(); }
}
// One line from the client (Claude Code): send it, connecting first if needed.
static void client_line(char *s, size_t n) {
  while (n && (s[n - 1] == '\r' || s[n - 1] == ' ')) n--;
  if (!n) return;
  char id[256]; int kind = scan_message(s, n, id, sizeof id);
  const char *err = NULL;
  if (ensure_conn(&err) < 0) { logf_("%s", err); if (kind == 1 && *id) fail_id(id, err); return; }
  if (kind == 1 && *id) inflight_add(id);
  if (write_all(conn, s, n) < 0 || write_all(conn, "\n", 1) < 0) drop_conn();
}

int main(void) {
  signal(SIGPIPE, SIG_IGN);
  char *in = NULL; size_t ilen = 0, icap = 0;
  int stdin_open = 1; long long drain_until = 0;
  for (;;) {
    if (!stdin_open) {
      if (n_inflight == 0 || conn < 0) break;
      if (now_ms() >= drain_until) { logf_("exiting with %d request(s) unanswered after %ds", n_inflight, DRAIN_MS / 1000); break; }
    }
    struct pollfd p[2]; int np = 0, si = -1, ci = -1;
    if (stdin_open) { si = np; p[np].fd = 0; p[np].events = POLLIN; p[np].revents = 0; np++; }
    if (conn >= 0) { ci = np; p[np].fd = conn; p[np].events = POLLIN; p[np].revents = 0; np++; }
    int r = poll(p, (nfds_t)np, stdin_open ? -1 : 500);
    if (r < 0) { if (errno == EINTR) continue; break; }
    if (ci >= 0 && (p[ci].revents & (POLLIN | POLLHUP | POLLERR))) read_conn();
    if (si >= 0 && (p[si].revents & (POLLIN | POLLHUP | POLLERR))) {
      if (icap - ilen < 65536) { icap = icap ? icap * 2 : 131072; in = realloc(in, icap); if (!in) return 1; }
      ssize_t g = read(0, in + ilen, icap - ilen);
      if (g < 0 && errno == EINTR) continue;
      if (g <= 0) {
        if (ilen) { client_line(in, ilen); ilen = 0; }
        stdin_open = 0; drain_until = now_ms() + DRAIN_MS;
        continue;
      }
      ilen += (size_t)g;
      size_t start = 0;
      for (size_t i = 0; i < ilen; i++) if (in[i] == '\n') { client_line(in + start, i - start); start = i + 1; }
      memmove(in, in + start, ilen - start); ilen -= start;
      if (ilen > MAX_LINE) { logf_("a request line is too long"); ilen = 0; }
    }
  }
  if (conn >= 0) close(conn);
  return 0;
}
