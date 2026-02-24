const MAP_STYLE = {
  version: 8,
  name: 'mesh-dark-outline',
  glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
  sources: {
    countries: {
      type: 'geojson',
      data: 'https://raw.githubusercontent.com/datasets/geo-countries/master/data/countries.geojson'
    }
  },
  layers: [
    { id: 'bg', type: 'background', paint: { 'background-color': '#070c14' } },
    {
      id: 'countries-fill',
      type: 'fill',
      source: 'countries',
      paint: { 'fill-color': '#0a121d', 'fill-opacity': 0.42 }
    },
    {
      id: 'countries-line',
      type: 'line',
      source: 'countries',
      paint: { 'line-color': '#2e4a63', 'line-width': 0.9, 'line-opacity': 0.8 }
    }
  ]
};

const map = new maplibregl.Map({
  container: 'map',
  style: MAP_STYLE,
  center: [8, 28],
  zoom: 1.45,
  attributionControl: true,
  cooperativeGestures: true
});

let snapshot = null;
let hintDismissed = false;
const mapHint = document.getElementById('mapHint');
const pingList = document.getElementById('pingList');
const speedRange = document.getElementById('speedRange');
const speedValue = document.getElementById('speedValue');
const latencyFilter = document.getElementById('latencyFilter');
const latencyValue = document.getElementById('latencyValue');
let animatedLinks = [];
const packetPhase = new Map();
let lastAnimTs = 0;
let animStarted = false;
let animationSpeedMultiplier = 1.0;
let minLatencyMs = 0;
let currentLinks = [];

const jitterChart = echarts.init(document.getElementById('jitterChart'));
const latencyChart = echarts.init(document.getElementById('latencyChart'));

function dismissMapHint() {
  if (hintDismissed || !mapHint) return;
  hintDismissed = true;
  mapHint.classList.add('hidden');
  setTimeout(() => mapHint.remove(), 220);
}

function renderSummary(sum) {
  const root = document.getElementById('summary');
  root.innerHTML = '';
  const cards = [
    ['Sensors', sum.sensors_total],
    ['Online', sum.sensors_online],
    ['Warn', sum.sensors_warn],
    ['Down', sum.sensors_down],
  ];
  for (const [k, v] of cards) {
    const d = document.createElement('div');
    d.className = 'card';
    d.innerHTML = `<div class="k">${k}</div><div class="v">${v}</div>`;
    root.appendChild(d);
  }
}

function sensorFeatureCollection(sensors) {
  return {
    type: 'FeatureCollection',
    features: sensors.map((s) => ({
      type: 'Feature',
      properties: { id: s.id, status: s.status },
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] }
    }))
  };
}

function throughputLabel(link) {
  if (typeof link.throughput_mbps === 'number') return `${link.throughput_mbps.toFixed(2)} Mbps`;
  if (typeof link.throughput_kbps === 'number') return `${link.throughput_kbps.toFixed(1)} Kbps`;
  if (typeof link.throughput_bps === 'number') return `${Math.round(link.throughput_bps)} bps`;
  if (typeof link.packets_per_sec === 'number') return `${link.packets_per_sec.toFixed(1)} pps`;
  return 'n/a';
}

function bearingDegrees(fromLon, fromLat, toLon, toLat) {
  const dLon = (toLon - fromLon) * Math.PI / 180;
  const fromLatRad = fromLat * Math.PI / 180;
  const toLatRad = toLat * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(toLatRad);
  const x = Math.cos(fromLatRad) * Math.sin(toLatRad)
    - Math.sin(fromLatRad) * Math.cos(toLatRad) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}

function midpointFeatureCollection(links) {
  return {
    type: 'FeatureCollection',
    features: links.slice(0, 120).map((l) => ({
      type: 'Feature',
      properties: {
        bearing: bearingDegrees(l.from_lon, l.from_lat, l.to_lon, l.to_lat),
        throughput_label: throughputLabel(l)
      },
      geometry: {
        type: 'Point',
        coordinates: [
          (l.from_lon + l.to_lon) / 2,
          (l.from_lat + l.to_lat) / 2
        ]
      }
    }))
  };
}

function filteredLinks(links) {
  return links.filter((l) => l.latency_ms >= minLatencyMs);
}

function ensureMapLayers() {
  if (!map.getSource('sensors')) {
    map.addSource('sensors', { type: 'geojson', data: sensorFeatureCollection([]) });
    map.addLayer({
      id: 'sensor-rings',
      type: 'circle',
      source: 'sensors',
      paint: {
        'circle-color': '#d8e2ef',
        'circle-opacity': 0.13,
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 6, 6, 11]
      }
    });
    map.addLayer({
      id: 'sensor-dots',
      type: 'circle',
      source: 'sensors',
      paint: {
        'circle-color': [
          'match',
          ['get', 'status'],
          'online', '#29c17e',
          'warn', '#f4b400',
          '#e14b4b'
        ],
        'circle-stroke-color': '#d7e0ea',
        'circle-stroke-width': 1.3,
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 3.4, 6, 6.2]
      }
    });
  }

  if (!map.getSource('routes')) {
    map.addSource('routes', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] }
    });
    map.addLayer({
      id: 'routes-line',
      type: 'line',
      source: 'routes',
      paint: {
        'line-color': [
          'interpolate', ['linear'], ['get', 'latency'],
          20, '#4da3ff',
          80, '#3eb8c8',
          160, '#edb256',
          240, '#ef4444'
        ],
        'line-opacity': 0.42,
        'line-width': [
          'interpolate', ['linear'], ['get', 'latency'],
          20, 1.0,
          250, 2.8
        ]
      }
    }, 'sensor-rings');
  }

  if (!map.getSource('route-points')) {
    map.addSource('route-points', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] }
    });
    map.addLayer({
      id: 'route-arrows',
      type: 'symbol',
      source: 'route-points',
      layout: {
        'text-field': '▸',
        'text-size': ['interpolate', ['linear'], ['zoom'], 1, 9, 6, 14],
        'text-allow-overlap': false,
        'text-ignore-placement': false,
        'text-rotation-alignment': 'map',
        'text-rotate': ['get', 'bearing']
      },
      paint: {
        'text-color': '#66c8ff',
        'text-opacity': 0.68
      }
    }, 'sensor-rings');
    map.addLayer({
      id: 'route-throughput',
      type: 'symbol',
      source: 'route-points',
      minzoom: 2.4,
      layout: {
        'text-field': ['get', 'throughput_label'],
        'text-font': ['Open Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 2, 8.5, 6, 11],
        'text-offset': [0, 1.0]
      },
      paint: {
        'text-color': '#9cb9d7',
        'text-halo-color': 'rgba(6, 10, 16, 0.88)',
        'text-halo-width': 1.0
      }
    }, 'sensor-rings');
  }

  if (!map.getSource('packets')) {
    map.addSource('packets', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] }
    });
    map.addLayer({
      id: 'packets-glow',
      type: 'circle',
      source: 'packets',
      paint: {
        'circle-color': '#5fc2ff',
        'circle-opacity': 0.42,
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 2.5, 6, 6.2],
        'circle-blur': 0.65
      }
    });
    map.addLayer({
      id: 'packets-core',
      type: 'circle',
      source: 'packets',
      paint: {
        'circle-color': '#b7e4ff',
        'circle-opacity': 0.92,
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 1, 1.15, 6, 2.8],
        'circle-stroke-color': '#7dcfff',
        'circle-stroke-width': 0.25
      }
    });
  }
}

function renderSensors(sensors) {
  const src = map.getSource('sensors');
  if (!src) return;
  src.setData(sensorFeatureCollection(sensors));
}

function renderLinks(links) {
  const fc = {
    type: 'FeatureCollection',
    features: links.slice(0, 80).map((l) => ({
      type: 'Feature',
      properties: { latency: l.latency_ms },
      geometry: {
        type: 'LineString',
        coordinates: [[l.from_lon, l.from_lat], [l.to_lon, l.to_lat]],
      },
    })),
  };

  const src = map.getSource('routes');
  if (!src) return;
  src.setData(fc);

  const midpointSrc = map.getSource('route-points');
  if (midpointSrc) {
    midpointSrc.setData(midpointFeatureCollection(links));
  }

  animatedLinks = links.slice(0, 120);
  renderPingList(links);
}

function renderPingList(links) {
  if (!pingList) return;
  if (!links.length) {
    const msg = minLatencyMs > 0
      ? `No links match filter (>= ${Math.round(minLatencyMs)} ms)`
      : 'Waiting for active link telemetry...';
    pingList.innerHTML = `<div class="ping-empty">${msg}</div>`;
    return;
  }
  const top = [...links].sort((a, b) => a.latency_ms - b.latency_ms).slice(0, 14);
  pingList.innerHTML = top.map((l) => (
    `<div class="ping-row">
      <div class="ping-link">${l.from_id} -> ${l.to_id}</div>
      <div class="ping-latency">${l.latency_ms.toFixed(1)} ms</div>
      <div class="ping-jitter">j ${l.jitter_ms.toFixed(1)}</div>
    </div>`
  )).join('');
}

function lerpPoint(ax, ay, bx, by, t) {
  return [ax + (bx - ax) * t, ay + (by - ay) * t];
}

function animatePackets(ts) {
  const src = map.getSource('packets');
  if (!src || !map.isStyleLoaded()) {
    requestAnimationFrame(animatePackets);
    return;
  }

  if (lastAnimTs === 0) lastAnimTs = ts;
  const dt = Math.min((ts - lastAnimTs) / 1000, 0.05);
  lastAnimTs = ts;

  const features = [];
  for (const l of animatedLinks) {
    const key = `${l.from_id}|${l.to_id}`;
    let phase = packetPhase.get(key);
    if (phase === undefined) {
      phase = Math.random();
    }

    const speed = (0.12 + Math.max(0.02, 0.22 - (l.latency_ms / 1000))) * animationSpeedMultiplier;
    phase = (phase + speed * dt) % 1;
    packetPhase.set(key, phase);

    const p1 = lerpPoint(l.from_lon, l.from_lat, l.to_lon, l.to_lat, phase);
    const p2 = lerpPoint(l.from_lon, l.from_lat, l.to_lon, l.to_lat, (phase + 0.5) % 1);

    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: p1 }
    });
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: p2 }
    });
  }

  src.setData({ type: 'FeatureCollection', features });
  requestAnimationFrame(animatePackets);
}

function renderCharts(links) {
  const intra = links.filter(l => l.region_class === 'intra').slice(0, 24);
  jitterChart.setOption({
    backgroundColor: 'transparent',
    textStyle: { color: '#dbe4ef' },
    grid: { top: 24, left: 40, right: 18, bottom: 30 },
    xAxis: { type: 'category', data: intra.map((_, i) => `R${i+1}`), axisLabel: { color: '#bec8d5' }, axisLine: { lineStyle: { color: '#435369' } } },
    yAxis: { type: 'value', axisLabel: { color: '#bec8d5' }, splitLine: { lineStyle: { color: 'rgba(127,150,174,0.2)' } } },
    series: [
      { name: 'Median (ms)', type: 'line', smooth: true, data: intra.map(l => +l.latency_ms.toFixed(1)), lineStyle: { color: '#76a6ff' }, itemStyle: { color: '#76a6ff' } },
      { name: 'Jitter (ms)', type: 'line', smooth: true, data: intra.map(l => +l.jitter_ms.toFixed(1)), lineStyle: { color: '#9fd07a' }, itemStyle: { color: '#9fd07a' } }
    ],
    legend: { textStyle: { color: '#c8d2df' } }
  });

  const top = [...links].sort((a,b) => b.latency_ms - a.latency_ms).slice(0, 10);
  latencyChart.setOption({
    backgroundColor: 'transparent',
    textStyle: { color: '#dbe4ef' },
    grid: { top: 20, left: 80, right: 18, bottom: 26 },
    xAxis: { type: 'value', axisLabel: { color: '#bec8d5' }, splitLine: { lineStyle: { color: 'rgba(127,150,174,0.2)' } } },
    yAxis: { type: 'category', data: top.map(l => `${l.from_id}→${l.to_id}`), axisLabel: { color: '#bec8d5' } },
    series: [{ type: 'bar', data: top.map(l => +l.latency_ms.toFixed(1)), itemStyle: { color: '#d39f63' } }]
  });
}

function renderAllLinkViews() {
  const links = filteredLinks(currentLinks);
  renderLinks(links);
  renderCharts(links);
}

function applySnapshot(data) {
  snapshot = data;
  currentLinks = Array.isArray(data.links) ? data.links : [];
  renderSummary(data.summary);
  if (map.isStyleLoaded()) {
    ensureMapLayers();
    renderSensors(data.sensors);
    renderAllLinkViews();
  } else {
    map.once('load', () => {
      ensureMapLayers();
      renderSensors(data.sensors);
      renderAllLinkViews();
    });
  }
}

if (speedRange && speedValue) {
  speedRange.addEventListener('input', () => {
    animationSpeedMultiplier = Number(speedRange.value) || 1.0;
    speedValue.textContent = `${animationSpeedMultiplier.toFixed(1)}x`;
  });
}

if (latencyFilter && latencyValue) {
  latencyFilter.addEventListener('input', () => {
    minLatencyMs = Number(latencyFilter.value) || 0;
    latencyValue.textContent = `${Math.round(minLatencyMs)} ms`;
    if (map.isStyleLoaded()) renderAllLinkViews();
  });
}

async function initialLoad() {
  const resp = await fetch('/api/snapshot');
  if (!resp.ok) return;
  applySnapshot(await resp.json());
}

function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onmessage = (ev) => {
    try { applySnapshot(JSON.parse(ev.data)); } catch (_) {}
  };
  ws.onclose = () => setTimeout(connectWS, 1500);
}

window.addEventListener('resize', () => {
  jitterChart.resize();
  latencyChart.resize();
  map.resize();
});

initialLoad();
connectWS();

map.on('load', () => {
  ensureMapLayers();
  if (snapshot) {
    renderSensors(snapshot.sensors);
    renderAllLinkViews();
  }

  const container = map.getContainer();
  container.addEventListener('wheel', (ev) => {
    if (ev.ctrlKey || ev.metaKey) dismissMapHint();
  }, { passive: true });
  container.addEventListener('pointerdown', () => dismissMapHint(), { once: true });

  setTimeout(() => dismissMapHint(), 9000);

  if (!animStarted) {
    animStarted = true;
    requestAnimationFrame(animatePackets);
  }
});
