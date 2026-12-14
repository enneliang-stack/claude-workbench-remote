package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"sync/atomic"
	"testing"
	"time"
)

func TestCacheableRequest(t *testing.T) {
	cases := map[string]bool{
		"/m.js":                 true,
		"/m.css":                true,
		"/ref-digest.js":        true,
		"/icon-192.png":         true,
		"/m/index.html":         false,
		"/sw.js":                false,
		"/api/bootstrap":        false,
		"/manifest.webmanifest": false,
	}
	for p, want := range cases {
		if got := cacheableRequest(http.MethodGet, p); got != want {
			t.Errorf("cacheableRequest(%q)=%v want %v", p, got, want)
		}
	}
	if cacheableRequest(http.MethodPost, "/m.js") {
		t.Error("POST must not be cacheable")
	}
}

func TestServeCachedGzip(t *testing.T) {
	body := bytes.Repeat([]byte("console.log('hello');\n"), 500)
	e := &cacheEntry{
		status:  http.StatusOK,
		header:  http.Header{"Content-Type": {"text/javascript"}},
		body:    body,
		expires: time.Now().Add(time.Minute),
	}

	req := httptest.NewRequest(http.MethodGet, "/m.js", nil)
	req.Header.Set("Accept-Encoding", "gzip, deflate")
	rec := httptest.NewRecorder()
	serveCached(rec, req, e)
	resp := rec.Result()
	defer resp.Body.Close()
	if resp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected gzip, got %q", resp.Header.Get("Content-Encoding"))
	}
	zr, err := gzip.NewReader(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, body) {
		t.Fatal("gzip body mismatch")
	}
	if resp.Header.Get("Cache-Control") != "public, max-age=600" {
		t.Fatalf("cache-control=%q", resp.Header.Get("Cache-Control"))
	}
}

func TestServeCachedIdentity(t *testing.T) {
	body := []byte("body")
	e := &cacheEntry{
		status:  http.StatusOK,
		header:  http.Header{"Content-Type": {"text/plain"}},
		body:    body,
		expires: time.Now().Add(time.Minute),
	}
	req := httptest.NewRequest(http.MethodGet, "/m.js", nil)
	req.Header.Set("Accept-Encoding", "identity")
	rec := httptest.NewRecorder()
	serveCached(rec, req, e)
	if rec.Body.Len() != len(body) || rec.Body.String() != "body" {
		t.Fatalf("unexpected body %q", rec.Body.String())
	}
}

func resetCache() {
	cacheMu.Lock()
	cache = make(map[string]*cacheEntry)
	cacheTotal = 0
	cacheMu.Unlock()
}

func makeResponse(method, path, ct, cc string, body []byte, gzipOK bool) *http.Response {
	req := httptest.NewRequest(method, path, nil)
	if gzipOK {
		req.Header.Set("Accept-Encoding", "gzip, deflate")
	}
	h := http.Header{"Content-Type": {ct}}
	if cc != "" {
		h.Set("Cache-Control", cc)
	}
	return &http.Response{
		StatusCode:    http.StatusOK,
		Header:        h,
		Body:          io.NopCloser(bytes.NewReader(body)),
		ContentLength: int64(len(body)),
		Request:       req,
	}
}

func TestModifyResponseStaticGzipAndCache(t *testing.T) {
	resetCache()
	body := bytes.Repeat([]byte("console.log('hello');\n"), 500)
	resp := makeResponse(http.MethodGet, "/m.js", "text/javascript", "no-cache", body, true)
	if err := modifyResponse(resp); err != nil {
		t.Fatal(err)
	}
	if resp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("encoding=%q", resp.Header.Get("Content-Encoding"))
	}
	if resp.Header.Get("Cache-Control") != "public, max-age=600" {
		t.Fatalf("cache-control=%q", resp.Header.Get("Cache-Control"))
	}
	if cacheGet("/m.js") == nil {
		t.Fatal("static asset not cached")
	}
	zr, err := gzip.NewReader(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, body) {
		t.Fatal("gzip body mismatch")
	}
}

func TestModifyResponsePageGzipNoCache(t *testing.T) {
	resetCache()
	body := bytes.Repeat([]byte("<div>page</div>\n"), 200)
	resp := makeResponse(http.MethodGet, "/m/index.html", "text/html; charset=utf-8", "", body, true)
	if err := modifyResponse(resp); err != nil {
		t.Fatal(err)
	}
	if resp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("encoding=%q", resp.Header.Get("Content-Encoding"))
	}
	if cacheGet("/m/index.html") != nil {
		t.Fatal("page must not be cached")
	}
}

func TestModifyResponseSSENotTouched(t *testing.T) {
	resetCache()
	body := []byte("data: hello\n\n")
	resp := makeResponse(http.MethodGet, "/api/stream", "text/event-stream; charset=utf-8",
		"no-cache, no-transform", body, true)
	if err := modifyResponse(resp); err != nil {
		t.Fatal(err)
	}
	if resp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("SSE must not be compressed, got %q", resp.Header.Get("Content-Encoding"))
	}
	got, _ := io.ReadAll(resp.Body)
	if string(got) != string(body) {
		t.Fatalf("SSE body changed: %q", got)
	}
}

func TestModifyResponseIdentityStillCaches(t *testing.T) {
	resetCache()
	body := []byte("body")
	resp := makeResponse(http.MethodGet, "/m.css", "text/css", "no-cache", body, false)
	if err := modifyResponse(resp); err != nil {
		t.Fatal(err)
	}
	if resp.Header.Get("Content-Encoding") != "" {
		t.Fatal("identity request must not get gzip")
	}
	if cacheGet("/m.css") == nil {
		t.Fatal("static asset should still be cached")
	}
}

func TestCacheKeyIncludesQuery(t *testing.T) {
	resetCache()
	body := []byte("body-v1")
	resp := makeResponse(http.MethodGet, "/m.css?v=20261201i", "text/css", "no-cache", body, false)
	if err := modifyResponse(resp); err != nil {
		t.Fatal(err)
	}
	if cacheGet("/m.css?v=20261201i") == nil {
		t.Fatal("versioned asset should be cached under its full URI")
	}
	if cacheGet("/m.css?v=20261201j") != nil {
		t.Fatal("different ?v= must not hit the old cache entry")
	}
}

func TestCachePutGet(t *testing.T) {
	cacheMu.Lock()
	cache = make(map[string]*cacheEntry)
	cacheTotal = 0
	cacheMu.Unlock()

	h := http.Header{"Content-Type": {"text/css"}, "Set-Cookie": {"secret=1"}}
	cachePut("/m.css", h, []byte("body"))
	e := cacheGet("/m.css")
	if e == nil || string(e.body) != "body" {
		t.Fatal("cache miss")
	}
	if e.header.Get("Set-Cookie") != "" {
		t.Fatal("Set-Cookie must not be cached")
	}
}

func TestCompressedAssetsThroughProxy(t *testing.T) {
	resetCache()
	plain := bytes.Repeat([]byte("console.log('mobile');\n"), 150)
	encoded, ok := gzipBytes(plain)
	if !ok {
		t.Fatal("bad gzip fixture")
	}
	var hits atomic.Int32
	pc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Header.Get("X-Forwarded-For") == "" {
			t.Error("missing forwarded address")
		}
		w.Header().Set("Content-Type", "text/javascript")
		w.Header().Set("Set-Cookie", "example=1")
		if r.Header.Get(assetGzipHeader) == "1" && r.URL.Path != "/legacy.js" {
			w.Header().Set("Content-Encoding", "gzip")
			w.Header().Set("ETag", "\"compressed\"")
			w.Write(encoded)
		} else {
			w.Write(plain)
		}
	}))
	defer pc.Close()
	target, _ := url.Parse(pc.URL)
	p := httputil.NewSingleHostReverseProxy(target)
	p.Transport = &http.Transport{DisableCompression: true}
	defer p.Transport.(*http.Transport).CloseIdleConnections()
	p.ModifyResponse = modifyResponse
	proxy := withAssetCache(p)
	check := func(uri, accept string, compressed, cached bool) {
		t.Helper()
		before := hits.Load()
		r := httptest.NewRequest(http.MethodGet, uri, nil)
		r.Header.Set("Accept-Encoding", accept)
		r.Header.Set(assetGzipHeader, "1") // 客户端传入的标志不能代替协商。
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, r)
		if w.Code != 200 || (hits.Load() == before) != cached {
			t.Fatalf("%s %s status=%d expected cached=%t", uri, accept, w.Code, cached)
		}
		if cached && w.Header().Get("Set-Cookie") != "" {
			t.Fatal("cached cookie")
		}
		want := plain
		if compressed {
			want = encoded
			if w.Header().Get("Content-Encoding") != "gzip" || (uri != "/legacy.js" && w.Header().Get("ETag") != "\"compressed\"") {
				t.Fatal("lost gzip headers")
			}
		} else if w.Header().Get("Content-Encoding") != "" {
			t.Fatal("wrong encoding")
		}
		if !bytes.Equal(w.Body.Bytes(), want) {
			t.Fatal("bytes changed or double gzip")
		}
	}
	check("/m.js?v=1", "gzip, deflate", true, false)
	check("/m.js?v=1", "gzip", true, true)
	check("/m.js?v=1", "identity", false, false)
	check("/m.js?v=1", "gzip;q=0", false, true)
	check("/m.js?v=1", "gzip", true, true)
	check("/m.js?v=2", "gzip", true, false)
	check("/m.css?v=1", "gzip", true, false)
	check("/m.css?v=1", "gzip", true, true)
	check("/legacy.js", "gzip", true, false) // 旧服务器不处理新头，手机仍缓存原文。
	check("/legacy.js", "identity", false, true)
}

func TestOnlyAssetRequestsOptIn(t *testing.T) {
	resetCache()
	for _, tc := range []struct{ method, target, rnge string }{
		{"GET", "/m.html", ""}, {"GET", "/api/bootstrap", ""}, {"GET", "/api/stream", ""},
		{"GET", "/sw.js", ""}, {"GET", "/foo.js", "bytes=2-5"}, {"HEAD", "/m.js", ""}, {"POST", "/m.js", ""},
	} {
		r := httptest.NewRequest(tc.method, tc.target, nil)
		r.Header.Set("Range", tc.rnge)
		r.Header.Set("Accept-Encoding", "gzip")
		r.Header.Set(assetGzipHeader, "1")
		withAssetCache(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get(assetGzipHeader) != "" {
				t.Errorf("opted in: %v", tc)
			}
		})).ServeHTTP(httptest.NewRecorder(), r)
	}
}
