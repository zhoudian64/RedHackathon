package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed web
var webFS embed.FS

var sessionNameCleaner = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

const ledProxyTimeout = 10 * time.Second

type App struct {
	dataRoot string
	mux      *http.ServeMux

	sessionMu sync.Mutex

	streamMu sync.RWMutex
	streams  map[string]map[*wsClient]struct{}
}

type SessionMetadata struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Device    string    `json:"device,omitempty"`
	Notes     string    `json:"notes,omitempty"`
	CreatedAt time.Time `json:"created_at"`
}

type Sample struct {
	TMs        int64   `json:"t_ms"`
	DeviceTSMs int64   `json:"device_ts_ms,omitempty"`
	AX         float64 `json:"ax"`
	AY         float64 `json:"ay"`
	AZ         float64 `json:"az"`
	GX         float64 `json:"gx"`
	GY         float64 `json:"gy"`
	GZ         float64 `json:"gz"`
}

type Label struct {
	ID        string    `json:"id"`
	StartMs   int64     `json:"start_ms"`
	EndMs     int64     `json:"end_ms"`
	Gesture   string    `json:"gesture"`
	Zone      string    `json:"zone"`
	Comment   string    `json:"comment,omitempty"`
	CreatedAt time.Time `json:"created_at"`
}

type createSessionRequest struct {
	Name   string `json:"name"`
	Device string `json:"device"`
	Notes  string `json:"notes"`
}

type ingestRequest struct {
	SessionID string   `json:"session_id,omitempty"`
	Samples   []Sample `json:"samples"`
}

type createLabelRequest struct {
	StartMs int64  `json:"start_ms"`
	EndMs   int64  `json:"end_ms"`
	Gesture string `json:"gesture"`
	Zone    string `json:"zone"`
	Comment string `json:"comment"`
}

type sessionDetail struct {
	SessionMetadata
	SampleCount int `json:"sample_count"`
	LabelCount  int `json:"label_count"`
}

type ledProxyRequest struct {
	DeviceIP   string `json:"device_ip"`
	Power      bool   `json:"power"`
	Brightness int    `json:"brightness"`
	R          int    `json:"r"`
	G          int    `json:"g"`
	B          int    `json:"b"`
}

type wsClient struct {
	conn net.Conn
	mu   sync.Mutex
}

func main() {
	addr := flag.String("addr", ":8080", "listen address")
	dataRoot := flag.String("data", "./data", "session data directory")
	session := flag.String("session", "", "create (if needed) and use this session for UDP ingest")
	udpAddr := flag.String("udp", "", "UDP listen address for sample ingest, e.g. :9000")
	flag.Parse()

	app, err := NewApp(*dataRoot)
	if err != nil {
		log.Fatalf("init app: %v", err)
	}

	// Auto-create session when --session is given.
	if *session != "" {
		sid, err := app.ensureSession(*session)
		if err != nil {
			log.Fatalf("ensure session: %v", err)
		}
		log.Printf("session ready: %s", sid)
		*session = sid
	}

	if err := app.startUDPIngest(*udpAddr, *session); err != nil {
		log.Fatalf("init udp: %v", err)
	}

	log.Printf("listening on %s  data: %s", *addr, *dataRoot)
	if err := http.ListenAndServe(*addr, app.mux); err != nil {
		log.Fatal(err)
	}
}

func NewApp(dataRoot string) (*App, error) {
	if err := os.MkdirAll(dataRoot, 0o755); err != nil {
		return nil, err
	}

	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		return nil, err
	}

	app := &App{
		dataRoot: dataRoot,
		mux:      http.NewServeMux(),
		streams:  make(map[string]map[*wsClient]struct{}),
	}

	fileServer := http.FileServer(http.FS(sub))
	app.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		fileServer.ServeHTTP(w, r)
	})
	app.mux.HandleFunc("/api/led/proxy", app.handleLEDProxy)
	app.mux.HandleFunc("/api/sessions", app.handleSessions)
	app.mux.HandleFunc("/api/sessions/", app.handleSessionRoutes)

	return app, nil
}

func (a *App) handleSessions(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		sessions, err := a.listSessions()
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"sessions": sessions})
	case http.MethodPost:
		var req createSessionRequest
		if err := decodeJSON(r.Body, &req); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		meta, err := a.createSession(req)
		if err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusCreated, meta)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (a *App) handleLEDProxy(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	var req ledProxyRequest
	if err := decodeJSON(r.Body, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if req.Brightness < 0 || req.Brightness > 255 || req.R < 0 || req.R > 255 || req.G < 0 || req.G > 255 || req.B < 0 || req.B > 255 {
		writeError(w, http.StatusBadRequest, fmt.Errorf("brightness and rgb must be between 0 and 255"))
		return
	}

	baseURL, err := normalizeLEDBaseURL(req.DeviceIP)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}

	values := url.Values{}
	if req.Power {
		values.Set("power", "on")
	} else {
		values.Set("power", "off")
	}
	values.Set("brightness", strconv.Itoa(req.Brightness))
	values.Set("r", strconv.Itoa(req.R))
	values.Set("g", strconv.Itoa(req.G))
	values.Set("b", strconv.Itoa(req.B))

	targetURL := baseURL + "/api/led?" + values.Encode()
	httpReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, targetURL, nil)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	resp, err := (&http.Client{Timeout: ledProxyTimeout}).Do(httpReq)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || isNetTimeout(err) {
			writeError(w, http.StatusBadGateway, fmt.Errorf("device request timed out after %s: %w", ledProxyTimeout, err))
			return
		}
		writeError(w, http.StatusBadGateway, err)
		return
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}

	if resp.StatusCode >= 400 {
		message := strings.TrimSpace(string(body))
		if message == "" {
			message = resp.Status
		}
		writeError(w, http.StatusBadGateway, fmt.Errorf("device error: %s", message))
		return
	}

	var payload any
	if err := json.Unmarshal(body, &payload); err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"device_url": targetURL,
			"raw":        strings.TrimSpace(string(body)),
		})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"device_url": targetURL,
		"device":     payload,
	})
}

func (a *App) handleSessionRoutes(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/api/sessions/")
	parts := strings.Split(strings.Trim(trimmed, "/"), "/")
	if len(parts) < 1 || parts[0] == "" {
		w.WriteHeader(http.StatusNotFound)
		return
	}

	sessionID := parts[0]
	if len(parts) == 1 && r.Method == http.MethodGet {
		detail, err := a.getSessionDetail(sessionID)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, os.ErrNotExist) {
				status = http.StatusNotFound
			}
			writeError(w, status, err)
			return
		}
		writeJSON(w, http.StatusOK, detail)
		return
	}

	if len(parts) < 2 {
		w.WriteHeader(http.StatusNotFound)
		return
	}

	switch parts[1] {
	case "samples":
		a.handleSamples(w, r, sessionID)
	case "labels":
		a.handleLabels(w, r, sessionID)
	case "stream":
		a.handleSessionStream(w, r, sessionID)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func (a *App) handleSamples(w http.ResponseWriter, r *http.Request, sessionID string) {
	switch r.Method {
	case http.MethodGet:
		sinceMs, _ := strconv.ParseInt(r.URL.Query().Get("since_ms"), 10, 64)
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		if limit <= 0 {
			limit = 1200
		}

		samples, err := a.readSamples(sessionID, sinceMs, limit)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, os.ErrNotExist) {
				status = http.StatusNotFound
			}
			writeError(w, status, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"samples": samples})
	case http.MethodPost:
		var req ingestRequest
		body, err := io.ReadAll(r.Body)
		if err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		if err := json.Unmarshal(body, &req); err != nil {
			// Not a batch request — try single sample.
			var sample Sample
			if err := json.Unmarshal(body, &sample); err != nil {
				writeError(w, http.StatusBadRequest, fmt.Errorf("invalid sample payload"))
				return
			}
			req.Samples = []Sample{sample}
		} else if len(req.Samples) == 0 {
			// Parsed as ingestRequest but no samples — try single sample fallback.
			var sample Sample
			if err := json.Unmarshal(body, &sample); err != nil {
				writeError(w, http.StatusBadRequest, fmt.Errorf("invalid sample payload"))
				return
			}
			req.Samples = []Sample{sample}
		}
		count, err := a.appendSamples(sessionID, req.Samples)
		if err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, os.ErrNotExist) {
				status = http.StatusNotFound
			}
			writeError(w, status, err)
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"accepted": count})
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

// ensureSession finds an existing session by name or creates a new one.
// Returns the session ID (directory name).
func (a *App) ensureSession(name string) (string, error) {
	name = sanitizeName(name)
	if name == "" {
		return "", fmt.Errorf("session name is required")
	}

	// Check if a session with this name already exists.
	entries, err := os.ReadDir(a.dataRoot)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		metaPath := filepath.Join(a.dataRoot, entry.Name(), "metadata.json")
		var meta SessionMetadata
		if err := readJSONFile(metaPath, &meta); err != nil {
			continue
		}
		if meta.Name == name {
			return meta.ID, nil
		}
	}

	// Not found — create.
	meta, err := a.createSession(createSessionRequest{Name: name})
	if err != nil {
		return "", err
	}
	return meta.ID, nil
}

func (a *App) startUDPIngest(addr, defaultSessionID string) error {
	addr = strings.TrimSpace(addr)
	defaultSessionID = strings.TrimSpace(defaultSessionID)
	if addr == "" {
		return nil
	}
	if defaultSessionID == "" {
		return fmt.Errorf("--session is required when --udp is set")
	}

	conn, err := net.ListenPacket("udp", addr)
	if err != nil {
		return err
	}
	log.Printf("udp ingest listening on %s for default session %s", addr, defaultSessionID)

	go func() {
		defer conn.Close()

		buf := make([]byte, 2*1024*1024)
		for {
			n, remoteAddr, err := conn.ReadFrom(buf)
			if err != nil {
				log.Printf("udp ingest read error: %v", err)
				continue
			}

			targetSessionID, samples, err := decodeIngestPacket(buf[:n], defaultSessionID)
			if err != nil {
				log.Printf("udp ingest decode error from %s: %v", remoteAddr.String(), err)
				continue
			}
			if _, err := a.appendSamples(targetSessionID, samples); err != nil {
				log.Printf("udp ingest append error from %s to session %s: %v", remoteAddr.String(), targetSessionID, err)
				continue
			}
		}
	}()

	return nil
}

func (a *App) handleSessionStream(w http.ResponseWriter, r *http.Request, sessionID string) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if _, err := os.Stat(filepath.Join(a.dataRoot, sessionID)); err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, os.ErrNotExist) {
			status = http.StatusNotFound
		}
		writeError(w, status, err)
		return
	}
	if !headerContainsToken(r.Header, "Connection", "Upgrade") || !strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") {
		writeError(w, http.StatusBadRequest, fmt.Errorf("websocket upgrade required"))
		return
	}

	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		writeError(w, http.StatusBadRequest, fmt.Errorf("missing websocket key"))
		return
	}

	hijacker, ok := w.(http.Hijacker)
	if !ok {
		writeError(w, http.StatusInternalServerError, fmt.Errorf("websocket hijacking not supported"))
		return
	}

	conn, rw, err := hijacker.Hijack()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}

	acceptKey := websocketAcceptKey(key)
	response := fmt.Sprintf(
		"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
		acceptKey,
	)
	if _, err := rw.WriteString(response); err != nil {
		_ = conn.Close()
		return
	}
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return
	}

	client := &wsClient{conn: conn}
	a.addStreamClient(sessionID, client)

	go func() {
		defer func() {
			a.removeStreamClient(sessionID, client)
			_ = conn.Close()
		}()

		for {
			opcode, payload, err := readWebSocketFrame(conn)
			if err != nil {
				return
			}
			switch opcode {
			case 0x8:
				_ = client.writeFrame(0x8, payload)
				return
			case 0x9:
				if err := client.writeFrame(0xA, payload); err != nil {
					return
				}
			}
		}
	}()
}

func decodeIngestPacket(payload []byte, defaultSessionID string) (string, []Sample, error) {
	var req ingestRequest
	if err := json.Unmarshal(payload, &req); err == nil && len(req.Samples) > 0 {
		sessionID := strings.TrimSpace(req.SessionID)
		if sessionID == "" {
			sessionID = defaultSessionID
		}
		if sessionID == "" {
			return "", nil, fmt.Errorf("missing session_id")
		}
		return sessionID, req.Samples, nil
	}

	var sample Sample
	if err := json.Unmarshal(payload, &sample); err != nil {
		return "", nil, fmt.Errorf("invalid UDP JSON payload")
	}
	if defaultSessionID == "" {
		return "", nil, fmt.Errorf("missing default UDP session")
	}
	return defaultSessionID, []Sample{sample}, nil
}

func (a *App) addStreamClient(sessionID string, client *wsClient) {
	a.streamMu.Lock()
	defer a.streamMu.Unlock()

	if a.streams[sessionID] == nil {
		a.streams[sessionID] = make(map[*wsClient]struct{})
	}
	a.streams[sessionID][client] = struct{}{}
}

func (a *App) removeStreamClient(sessionID string, client *wsClient) {
	a.streamMu.Lock()
	defer a.streamMu.Unlock()

	clients := a.streams[sessionID]
	if clients == nil {
		return
	}
	delete(clients, client)
	if len(clients) == 0 {
		delete(a.streams, sessionID)
	}
}

func (a *App) broadcastSamples(sessionID string, samples []Sample) {
	if len(samples) == 0 {
		return
	}

	payload, err := json.Marshal(map[string]any{"samples": samples})
	if err != nil {
		return
	}

	a.streamMu.RLock()
	clients := make([]*wsClient, 0, len(a.streams[sessionID]))
	for client := range a.streams[sessionID] {
		clients = append(clients, client)
	}
	a.streamMu.RUnlock()

	for _, client := range clients {
		if err := client.writeFrame(0x1, payload); err != nil {
			a.removeStreamClient(sessionID, client)
			_ = client.conn.Close()
		}
	}
}

func (a *App) handleLabels(w http.ResponseWriter, r *http.Request, sessionID string) {
	switch r.Method {
	case http.MethodGet:
		labels, err := a.readLabels(sessionID)
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, os.ErrNotExist) {
				status = http.StatusNotFound
			}
			writeError(w, status, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"labels": labels})
	case http.MethodPost:
		var req createLabelRequest
		if err := decodeJSON(r.Body, &req); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		label, err := a.appendLabel(sessionID, req)
		if err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, os.ErrNotExist) {
				status = http.StatusNotFound
			}
			writeError(w, status, err)
			return
		}
		writeJSON(w, http.StatusCreated, label)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (a *App) createSession(req createSessionRequest) (SessionMetadata, error) {
	name := sanitizeName(req.Name)
	if name == "" {
		return SessionMetadata{}, fmt.Errorf("name is required")
	}

	a.sessionMu.Lock()
	defer a.sessionMu.Unlock()

	now := time.Now()
	id := fmt.Sprintf("%s_%s", now.Format("20060102_150405"), name)
	dir := filepath.Join(a.dataRoot, id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return SessionMetadata{}, err
	}

	meta := SessionMetadata{
		ID:        id,
		Name:      name,
		Device:    strings.TrimSpace(req.Device),
		Notes:     strings.TrimSpace(req.Notes),
		CreatedAt: now,
	}
	if err := writeJSONFile(filepath.Join(dir, "metadata.json"), meta); err != nil {
		return SessionMetadata{}, err
	}
	for _, name := range []string{"samples.jsonl", "labels.jsonl"} {
		file, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE, 0o644)
		if err != nil {
			return SessionMetadata{}, err
		}
		file.Close()
	}
	return meta, nil
}

func (a *App) listSessions() ([]sessionDetail, error) {
	entries, err := os.ReadDir(a.dataRoot)
	if err != nil {
		return nil, err
	}

	var sessions []sessionDetail
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		detail, err := a.getSessionDetail(entry.Name())
		if err != nil {
			continue
		}
		sessions = append(sessions, detail)
	}

	sort.Slice(sessions, func(i, j int) bool {
		return sessions[i].CreatedAt.After(sessions[j].CreatedAt)
	})
	return sessions, nil
}

func (a *App) getSessionDetail(sessionID string) (sessionDetail, error) {
	metaPath := filepath.Join(a.dataRoot, sessionID, "metadata.json")
	var meta SessionMetadata
	if err := readJSONFile(metaPath, &meta); err != nil {
		return sessionDetail{}, err
	}
	sampleCount, err := countJSONLLines(filepath.Join(a.dataRoot, sessionID, "samples.jsonl"))
	if err != nil {
		return sessionDetail{}, err
	}
	labelCount, err := countJSONLLines(filepath.Join(a.dataRoot, sessionID, "labels.jsonl"))
	if err != nil {
		return sessionDetail{}, err
	}
	return sessionDetail{
		SessionMetadata: meta,
		SampleCount:     sampleCount,
		LabelCount:      labelCount,
	}, nil
}

func (a *App) appendSamples(sessionID string, samples []Sample) (int, error) {
	// Fill in missing timestamps before acquiring the lock.
	now := time.Now().UnixMilli()
	for i := range samples {
		if samples[i].TMs == 0 {
			if samples[i].DeviceTSMs != 0 {
				samples[i].TMs = samples[i].DeviceTSMs
			} else {
				samples[i].TMs = now + int64(i)
			}
		}
	}

	a.sessionMu.Lock()
	if _, err := os.Stat(filepath.Join(a.dataRoot, sessionID)); err != nil {
		a.sessionMu.Unlock()
		return 0, err
	}
	err := appendJSONLLines(filepath.Join(a.dataRoot, sessionID, "samples.jsonl"), samples)
	a.sessionMu.Unlock()

	if err != nil {
		return 0, err
	}
	a.broadcastSamples(sessionID, samples)
	return len(samples), nil
}

func (a *App) readSamples(sessionID string, sinceMs int64, limit int) ([]Sample, error) {
	path := filepath.Join(a.dataRoot, sessionID, "samples.jsonl")

	// Fast path: read from file tail when we only need the latest samples.
	// This avoids scanning the entire file (critical for 10M+ line files).
	if sinceMs > 0 {
		samples, err := a.readSamplesTail(path, sinceMs, limit)
		if err == nil {
			return samples, nil
		}
		// Fall through to full scan on error.
	}

	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()

	ring := make([]Sample, limit)
	ringPos := 0
	ringCount := 0

	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var sample Sample
		if err := json.Unmarshal(line, &sample); err != nil {
			continue
		}
		if sample.TMs < sinceMs {
			continue
		}
		ring[ringPos] = sample
		ringPos = (ringPos + 1) % limit
		ringCount++
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}

	if ringCount == 0 {
		return nil, nil
	}
	if ringCount <= limit {
		return ring[:ringCount], nil
	}
	result := make([]Sample, limit)
	copy(result, ring[ringPos:])
	copy(result[limit-ringPos:], ring[:ringPos])
	return result, nil
}

// readSamplesTail reads from the end of a JSONL file, parsing backward until
// it has collected `limit` samples with t_ms >= sinceMs, or has scanned enough
// data to be confident no more matching samples exist further back.
func (a *App) readSamplesTail(path string, sinceMs int64, limit int) ([]Sample, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()

	fi, err := file.Stat()
	if err != nil {
		return nil, err
	}
	fileSize := fi.Size()
	if fileSize == 0 {
		return nil, nil
	}

	// Read backward in chunks.  Each JSONL line is ~120 bytes, so start
	// with a generous chunk and grow if we haven't found enough samples.
	const maxChunk = 4 * 1024 * 1024
	chunkSize := int64(limit) * 200 // ~200 bytes per line estimate
	if chunkSize < 64*1024 {
		chunkSize = 64 * 1024
	}
	if chunkSize > maxChunk {
		chunkSize = maxChunk
	}

	for {
		offset := fileSize - chunkSize
		if offset < 0 {
			offset = 0
		}
		readLen := fileSize - offset

		buf := make([]byte, readLen)
		if _, err := file.ReadAt(buf, offset); err != nil && err != io.EOF {
			return nil, err
		}

		// If we didn't start at byte 0, skip the first partial line.
		start := 0
		if offset > 0 {
			idx := bytes.IndexByte(buf, '\n')
			if idx >= 0 {
				start = idx + 1
			}
		}

		// Parse lines from this chunk.
		var samples []Sample
		for start < len(buf) {
			end := bytes.IndexByte(buf[start:], '\n')
			var line []byte
			if end < 0 {
				line = buf[start:]
				start = len(buf)
			} else {
				line = buf[start : start+end]
				start += end + 1
			}
			if len(line) == 0 {
				continue
			}
			var sample Sample
			if err := json.Unmarshal(line, &sample); err != nil {
				continue
			}
			if sample.TMs >= sinceMs {
				samples = append(samples, sample)
			}
		}

		// If we have enough, return the last `limit`.
		if len(samples) >= limit {
			return samples[len(samples)-limit:], nil
		}

		// If we already read from the beginning of the file, return what we have.
		if offset == 0 {
			return samples, nil
		}

		// If the earliest sample we found is already before sinceMs, we have
		// everything — no need to read further back.
		if len(samples) > 0 {
			// The chunk contains lines before sinceMs, so we're done.
			return samples, nil
		}

		// Need to read more — double the chunk size.
		chunkSize *= 2
		if chunkSize > fileSize {
			chunkSize = fileSize
		}
		if chunkSize > maxChunk {
			// File is huge and sinceMs matches nothing in the tail.
			// Fall through to full scan.
			return nil, fmt.Errorf("tail read exhausted")
		}
	}
}

func (a *App) appendLabel(sessionID string, req createLabelRequest) (Label, error) {
	a.sessionMu.Lock()
	defer a.sessionMu.Unlock()

	if _, err := os.Stat(filepath.Join(a.dataRoot, sessionID)); err != nil {
		return Label{}, err
	}
	req.Gesture = strings.TrimSpace(req.Gesture)
	req.Zone = strings.TrimSpace(req.Zone)
	if req.StartMs <= 0 || req.EndMs <= 0 || req.EndMs < req.StartMs {
		return Label{}, fmt.Errorf("invalid label range")
	}
	if req.Gesture == "" || req.Zone == "" {
		return Label{}, fmt.Errorf("gesture and zone are required")
	}

	label := Label{
		ID:        fmt.Sprintf("label_%d", time.Now().UnixNano()),
		StartMs:   req.StartMs,
		EndMs:     req.EndMs,
		Gesture:   req.Gesture,
		Zone:      req.Zone,
		Comment:   strings.TrimSpace(req.Comment),
		CreatedAt: time.Now(),
	}
	if err := appendJSONLLines(filepath.Join(a.dataRoot, sessionID, "labels.jsonl"), []Label{label}); err != nil {
		return Label{}, err
	}
	return label, nil
}

func (a *App) readLabels(sessionID string) ([]Label, error) {
	path := filepath.Join(a.dataRoot, sessionID, "labels.jsonl")
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()

	var labels []Label
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var label Label
		if err := json.Unmarshal([]byte(line), &label); err != nil {
			continue
		}
		labels = append(labels, label)
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	sort.Slice(labels, func(i, j int) bool {
		return labels[i].StartMs < labels[j].StartMs
	})
	return labels, nil
}

func sanitizeName(v string) string {
	v = strings.TrimSpace(v)
	v = strings.ToLower(v)
	v = sessionNameCleaner.ReplaceAllString(v, "_")
	return strings.Trim(v, "_")
}

func decodeJSON(r io.Reader, dst any) error {
	decoder := json.NewDecoder(r)
	decoder.DisallowUnknownFields()
	return decoder.Decode(dst)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]any{"error": err.Error()})
}

func writeJSONFile(path string, payload any) error {
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	defer file.Close()

	encoder := json.NewEncoder(file)
	encoder.SetIndent("", "  ")
	return encoder.Encode(payload)
}

func readJSONFile(path string, dst any) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	return json.NewDecoder(file).Decode(dst)
}

func appendJSONLLines[T any](path string, items []T) error {
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0o644)
	if err != nil {
		return err
	}
	defer file.Close()

	writer := bufio.NewWriter(file)
	for _, item := range items {
		line, err := json.Marshal(item)
		if err != nil {
			return err
		}
		if _, err := writer.Write(line); err != nil {
			return err
		}
		if err := writer.WriteByte('\n'); err != nil {
			return err
		}
	}
	return writer.Flush()
}

func normalizeLEDBaseURL(deviceIP string) (string, error) {
	deviceIP = strings.TrimSpace(deviceIP)
	if deviceIP == "" {
		return "", fmt.Errorf("device_ip is required")
	}
	if !strings.Contains(deviceIP, "://") {
		deviceIP = "http://" + deviceIP
	}

	parsed, err := url.Parse(deviceIP)
	if err != nil {
		return "", fmt.Errorf("invalid device_ip: %w", err)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", fmt.Errorf("device_ip must use http or https")
	}
	if parsed.Host == "" {
		return "", fmt.Errorf("device_ip host is required")
	}
	if parsed.Path != "" && parsed.Path != "/" {
		return "", fmt.Errorf("device_ip must not include a path")
	}
	return parsed.Scheme + "://" + parsed.Host, nil
}

func isNetTimeout(err error) bool {
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func headerContainsToken(header http.Header, key, token string) bool {
	for _, value := range header.Values(key) {
		for _, part := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func websocketAcceptKey(key string) string {
	sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	return base64.StdEncoding.EncodeToString(sum[:])
}

func readWebSocketFrame(conn net.Conn) (byte, []byte, error) {
	header := make([]byte, 2)
	if _, err := io.ReadFull(conn, header); err != nil {
		return 0, nil, err
	}

	opcode := header[0] & 0x0F
	payloadLen := int(header[1] & 0x7F)
	masked := header[1]&0x80 != 0

	switch payloadLen {
	case 126:
		extended := make([]byte, 2)
		if _, err := io.ReadFull(conn, extended); err != nil {
			return 0, nil, err
		}
		payloadLen = int(extended[0])<<8 | int(extended[1])
	case 127:
		extended := make([]byte, 8)
		if _, err := io.ReadFull(conn, extended); err != nil {
			return 0, nil, err
		}
		if extended[0] != 0 || extended[1] != 0 || extended[2] != 0 || extended[3] != 0 {
			return 0, nil, fmt.Errorf("websocket frame too large")
		}
		payloadLen = int(extended[4])<<24 | int(extended[5])<<16 | int(extended[6])<<8 | int(extended[7])
	}

	var maskKey [4]byte
	if masked {
		if _, err := io.ReadFull(conn, maskKey[:]); err != nil {
			return 0, nil, err
		}
	}

	payload := make([]byte, payloadLen)
	if _, err := io.ReadFull(conn, payload); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= maskKey[i%4]
		}
	}

	return opcode, payload, nil
}

func (c *wsClient) writeFrame(opcode byte, payload []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()

	var frame bytes.Buffer
	frame.WriteByte(0x80 | opcode)

	switch {
	case len(payload) < 126:
		frame.WriteByte(byte(len(payload)))
	case len(payload) <= 0xFFFF:
		frame.WriteByte(126)
		frame.WriteByte(byte(len(payload) >> 8))
		frame.WriteByte(byte(len(payload)))
	default:
		frame.WriteByte(127)
		frame.Write([]byte{
			0, 0, 0, 0,
			byte(len(payload) >> 24),
			byte(len(payload) >> 16),
			byte(len(payload) >> 8),
			byte(len(payload)),
		})
	}
	frame.Write(payload)

	_, err := c.conn.Write(frame.Bytes())
	return err
}

func countJSONLLines(path string) (int, error) {
	file, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer file.Close()

	// Fast newline counting with raw reads — no per-line allocation.
	buf := make([]byte, 256*1024)
	count := 0
	for {
		n, err := file.Read(buf)
		if n > 0 {
			count += bytes.Count(buf[:n], []byte{'\n'})
		}
		if err != nil {
			if err == io.EOF {
				break
			}
			return 0, err
		}
	}
	return count, nil
}
