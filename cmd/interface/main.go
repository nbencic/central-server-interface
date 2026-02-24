package main

import (
	"context"
	"encoding/json"
	"hash/fnv"
	"log"
	"math"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Sensor struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Region     string  `json:"region"`
	Lat        float64 `json:"lat"`
	Lon        float64 `json:"lon"`
	Status     string  `json:"status"`
	LastSeen   string  `json:"last_seen"`
	RecentTx1m int64   `json:"recent_tx_1m"`
}

type Link struct {
	FromID      string  `json:"from_id"`
	ToID        string  `json:"to_id"`
	FromLat     float64 `json:"from_lat"`
	FromLon     float64 `json:"from_lon"`
	ToLat       float64 `json:"to_lat"`
	ToLon       float64 `json:"to_lon"`
	LatencyMs   float64 `json:"latency_ms"`
	JitterMs    float64 `json:"jitter_ms"`
	PacketsPS   float64 `json:"packets_per_sec"`
	ThroughputK float64 `json:"throughput_kbps"`
	RegionClass string  `json:"region_class"`
}

type Snapshot struct {
	Timestamp string   `json:"timestamp"`
	Summary   Summary  `json:"summary"`
	Sensors   []Sensor `json:"sensors"`
	Links     []Link   `json:"links"`
}

type Summary struct {
	SensorsTotal  int `json:"sensors_total"`
	SensorsOnline int `json:"sensors_online"`
	SensorsWarn   int `json:"sensors_warn"`
	SensorsDown   int `json:"sensors_down"`
}

type server struct {
	pool      *pgxpool.Pool
	sensors   map[string]Sensor
	upgrader  websocket.Upgrader
	clientsMu sync.Mutex
	clients   map[*websocket.Conn]struct{}
}

func main() {
	listenAddr := envOr("LISTEN_ADDR", ":32000")
	postgresURL := envOr("POSTGRES_URL", "postgres://postgres:postgres@localhost:5432/central?sslmode=disable")
	debug := boolEnv("DEBUG", true)

	var pool *pgxpool.Pool
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	p, err := pgxpool.New(ctx, postgresURL)
	if err != nil {
		log.Printf("interface: postgres disabled (%v), running with synthetic metrics", err)
	} else {
		if pingErr := p.Ping(ctx); pingErr != nil {
			log.Printf("interface: postgres ping failed (%v), running with synthetic metrics", pingErr)
			p.Close()
		} else {
			pool = p
			log.Printf("interface: postgres connected")
		}
	}

	s := &server{
		pool:     pool,
		sensors:  defaultSensors(),
		clients:  map[*websocket.Conn]struct{}{},
		upgrader: websocket.Upgrader{CheckOrigin: func(_ *http.Request) bool { return true }},
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/api/healthz", s.handleHealth)
	mux.HandleFunc("/api/snapshot", s.handleSnapshot)
	mux.HandleFunc("/ws", s.handleWS)
	mux.Handle("/", http.FileServer(http.Dir("./static")))

	if debug {
		go s.broadcastLoop()
	}

	log.Printf("interface: listening on %s", listenAddr)
	if err := http.ListenAndServe(listenAddr, mux); err != nil {
		log.Fatalf("listen failed: %v", err)
	}
}

func (s *server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("ok"))
}

func (s *server) handleSnapshot(w http.ResponseWriter, _ *http.Request) {
	snap := s.buildSnapshot()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(snap)
}

func (s *server) handleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	s.clientsMu.Lock()
	s.clients[conn] = struct{}{}
	s.clientsMu.Unlock()

	_ = conn.WriteJSON(s.buildSnapshot())
	go func() {
		defer func() {
			s.clientsMu.Lock()
			delete(s.clients, conn)
			s.clientsMu.Unlock()
			_ = conn.Close()
		}()
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}()
}

func (s *server) broadcastLoop() {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for range t.C {
		snap := s.buildSnapshot()
		s.clientsMu.Lock()
		for c := range s.clients {
			_ = c.SetWriteDeadline(time.Now().Add(2 * time.Second))
			if err := c.WriteJSON(snap); err != nil {
				_ = c.Close()
				delete(s.clients, c)
			}
		}
		s.clientsMu.Unlock()
	}
}

func (s *server) buildSnapshot() Snapshot {
	now := time.Now().UTC()
	lastSeen := map[string]time.Time{}
	tx1m := map[string]int64{}

	if s.pool != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		rows, err := s.pool.Query(ctx, `
SELECT sensor_id, MAX(seen_at) AS last_seen, COUNT(*) FILTER (WHERE seen_at > NOW() - INTERVAL '1 minute') AS tx_1m
FROM tx_seen_events
GROUP BY sensor_id
`)
		if err == nil {
			for rows.Next() {
				var sid string
				var ls time.Time
				var c int64
				if scanErr := rows.Scan(&sid, &ls, &c); scanErr == nil {
					lastSeen[sid] = ls.UTC()
					tx1m[sid] = c
				}
			}
			rows.Close()
		}
		cancel()
	}

	sensors := make([]Sensor, 0, len(s.sensors))
	summary := Summary{}
	for _, base := range s.sensors {
		sn := base
		summary.SensorsTotal++
		if ls, ok := lastSeen[sn.ID]; ok {
			sn.LastSeen = ls.Format(time.RFC3339)
			delta := now.Sub(ls)
			sn.RecentTx1m = tx1m[sn.ID]
			switch {
			case delta <= 30*time.Second:
				sn.Status = "online"
				summary.SensorsOnline++
			case delta <= 2*time.Minute:
				sn.Status = "warn"
				summary.SensorsWarn++
			default:
				sn.Status = "down"
				summary.SensorsDown++
			}
		} else {
			sn.Status = "down"
			sn.LastSeen = ""
			sn.RecentTx1m = 0
			summary.SensorsDown++
		}
		sensors = append(sensors, sn)
	}
	sort.Slice(sensors, func(i, j int) bool { return sensors[i].ID < sensors[j].ID })

	links := make([]Link, 0)
	for i := 0; i < len(sensors); i++ {
		for j := i + 1; j < len(sensors); j++ {
			a, b := sensors[i], sensors[j]
			d := haversineKm(a.Lat, a.Lon, b.Lat, b.Lon)
			latency, jitter, klass := syntheticLinkMetrics(a, b, d)
			pps := math.Min(float64(a.RecentTx1m), float64(b.RecentTx1m)) / 60.0
			links = append(links, Link{
				FromID: a.ID, ToID: b.ID,
				FromLat: a.Lat, FromLon: a.Lon,
				ToLat: b.Lat, ToLon: b.Lon,
				LatencyMs:   latency,
				JitterMs:    jitter,
				PacketsPS:   pps,
				ThroughputK: pps * 2.2,
				RegionClass: klass,
			})
		}
	}

	return Snapshot{
		Timestamp: now.Format(time.RFC3339),
		Summary:   summary,
		Sensors:   sensors,
		Links:     links,
	}
}

func defaultSensors() map[string]Sensor {
	list := []Sensor{
		{ID: "jnb-01", Name: "Johannesburg", Region: "africa-south", Lat: -26.2041, Lon: 28.0473},
		{ID: "nyc-01", Name: "New York Metro", Region: "us-east", Lat: 40.7357, Lon: -74.1724},
		{ID: "mia-01", Name: "Miami", Region: "us-east", Lat: 25.7617, Lon: -80.1918},
		{ID: "ord-01", Name: "Chicago", Region: "us-central", Lat: 41.8781, Lon: -87.6298},
		{ID: "lax-01", Name: "Los Angeles", Region: "us-west", Lat: 34.0522, Lon: -118.2437},
		{ID: "sea-01", Name: "Seattle", Region: "us-west", Lat: 47.6062, Lon: -122.3321},
		{ID: "fra-01", Name: "Frankfurt", Region: "eu-center", Lat: 50.1109, Lon: 8.6821},
		{ID: "lhr-01", Name: "London", Region: "eu-west", Lat: 51.5074, Lon: -0.1278},
		{ID: "ams-01", Name: "Amsterdam", Region: "eu-west", Lat: 52.3676, Lon: 4.9041},
		{ID: "waw-01", Name: "Warsaw", Region: "eu-east", Lat: 52.2297, Lon: 21.0122},
		{ID: "sto-01", Name: "Stockholm", Region: "eu-north", Lat: 59.3293, Lon: 18.0686},
		{ID: "nrt-01", Name: "Tokyo", Region: "jp", Lat: 35.6762, Lon: 139.6503},
		{ID: "icn-01", Name: "Seoul", Region: "kr", Lat: 37.5665, Lon: 126.9780},
		{ID: "sgp-01", Name: "Singapore", Region: "sea", Lat: 1.3521, Lon: 103.8198},
		{ID: "bom-01", Name: "Mumbai", Region: "in", Lat: 19.0760, Lon: 72.8777},
		{ID: "blr-01", Name: "Bangalore", Region: "in", Lat: 12.9716, Lon: 77.5946},
		{ID: "tlv-01", Name: "Tel Aviv", Region: "middle-east", Lat: 32.0853, Lon: 34.7818},
		{ID: "syd-01", Name: "Sydney", Region: "oceania", Lat: -33.8688, Lon: 151.2093},
		{ID: "sao-01", Name: "Sao Paulo", Region: "latam", Lat: -23.5505, Lon: -46.6333},
		{ID: "scl-01", Name: "Santiago", Region: "latam", Lat: -33.4489, Lon: -70.6693},
	}
	out := make(map[string]Sensor, len(list))
	for _, s := range list {
		out[s.ID] = s
	}
	return out
}

func haversineKm(lat1, lon1, lat2, lon2 float64) float64 {
	const r = 6371.0
	dLat := degToRad(lat2 - lat1)
	dLon := degToRad(lon2 - lon1)
	a := math.Sin(dLat/2)*math.Sin(dLat/2) + math.Cos(degToRad(lat1))*math.Cos(degToRad(lat2))*math.Sin(dLon/2)*math.Sin(dLon/2)
	c := 2 * math.Atan2(math.Sqrt(a), math.Sqrt(1-a))
	return r * c
}

func syntheticLinkMetrics(a, b Sensor, distKm float64) (latencyMs, jitterMs float64, klass string) {
	sameRegion := a.Region == b.Region
	aContinent := continentForRegion(a.Region)
	bContinent := continentForRegion(b.Region)
	sameContinent := aContinent == bContinent

	klass = "inter"
	if sameRegion {
		klass = "intra"
	}

	// Baseline RTT in ms from fiber propagation with path inflation.
	latency := distKm * 0.0108
	switch {
	case sameRegion:
		latency = latency*0.72 + 2.0
	case sameContinent:
		latency = latency*0.92 + 6.0
	default:
		latency = latency*1.08 + 14.0 + transoceanicPenalty(aContinent, bContinent)
	}

	// Deterministic per-link variation to avoid uniform synthetic values.
	latency *= pairSpread(a.ID, b.ID, 0.92, 1.08)
	if latency < 3.0 {
		latency = 3.0
	}

	jitter := 1.2 + math.Sqrt(latency)*0.25
	if !sameRegion {
		jitter += 0.8
	}
	if !sameContinent {
		jitter += 1.7
	}
	jitter *= pairSpread(a.ID, b.ID, 0.85, 1.15)
	if jitter < 0.8 {
		jitter = 0.8
	}

	return round1(latency), round1(jitter), klass
}

func continentForRegion(region string) string {
	switch {
	case strings.HasPrefix(region, "us-"):
		return "na"
	case strings.HasPrefix(region, "eu-"):
		return "eu"
	case strings.HasPrefix(region, "africa-"):
		return "af"
	case region == "latam":
		return "sa"
	case region == "oceania":
		return "oc"
	case region == "jp" || region == "kr" || region == "sea" || region == "in" || region == "middle-east":
		return "as"
	default:
		return "other"
	}
}

func transoceanicPenalty(aContinent, bContinent string) float64 {
	pair := aContinent + "|" + bContinent
	if aContinent > bContinent {
		pair = bContinent + "|" + aContinent
	}
	switch pair {
	case "eu|na":
		return 10.0
	case "as|na":
		return 22.0
	case "as|eu":
		return 16.0
	case "af|eu":
		return 8.0
	case "as|oc":
		return 12.0
	case "eu|sa":
		return 20.0
	case "as|sa":
		return 30.0
	case "af|as":
		return 18.0
	case "na|oc":
		return 18.0
	case "na|sa":
		return 9.0
	default:
		return 12.0
	}
}

func pairSpread(aID, bID string, min, max float64) float64 {
	h := fnv.New32a()
	_, _ = h.Write([]byte(aID))
	_, _ = h.Write([]byte("|"))
	_, _ = h.Write([]byte(bID))
	v := float64(h.Sum32()%1000) / 1000.0
	return min + (max-min)*v
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}

func degToRad(d float64) float64 { return d * math.Pi / 180.0 }

func envOr(k, def string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return def
}

func boolEnv(k string, def bool) bool {
	v := strings.TrimSpace(strings.ToLower(os.Getenv(k)))
	if v == "" {
		return def
	}
	return v == "1" || v == "true" || v == "yes" || v == "on"
}
