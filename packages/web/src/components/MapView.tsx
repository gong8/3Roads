import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useEffect, useRef } from "react";

/** CARTO key from packages/web/.env (VITE_CARTO_API_KEY); without it CARTO serves "API KEY REQUIRED" tiles */
const CARTO_KEY = import.meta.env.VITE_CARTO_API_KEY as string | undefined;
const keyParam = CARTO_KEY ? `?key=${encodeURIComponent(CARTO_KEY)}` : "";
/** Tiles without place names, so the map doesn't give the answer away. */
const TILES = `https://{s}.basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}{r}.png${keyParam}`;
const LABELLED_TILES = `https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png${keyParam}`;
const ATTRIBUTION =
	'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>';

/**
 * Frames stop at these latitudes: the map's projection stretches polar land so much that fitting
 * all of Canada or Russia (to ~80°N) zooms out to the whole world.
 */
const FRAME_NORTH = 62;
const FRAME_SOUTH = -56;
/** Never frame wider than this; a country-sized frame is around zoom 4-6 */
const MIN_FRAME_ZOOM = 3;

/** A card's frame ("[south, west, north, east]") as Leaflet bounds, or null if it has none. */
function parseBounds(bounds: string | null, lat: number): L.LatLngBounds | null {
	if (!bounds) return null;
	try {
		const [s, w, n, e] = JSON.parse(bounds) as number[];
		// Clip the polar parts, but keep a margin around a point that is itself far north or south
		const north = Math.max(Math.min(n, FRAME_NORTH), Math.min(lat + 3, n));
		const south = Math.min(Math.max(s, FRAME_SOUTH), Math.max(lat - 3, s));
		return L.latLngBounds([south, w], [north, e]);
	} catch {
		return null;
	}
}

/** Pixels kept between the point and the map's edge */
const EDGE_MARGIN = 60;

/**
 * The center to use instead of `center` so `point` is on screen at zoom `z`: when a wide frame
 * can't fit (Russia, with St Petersburg at its far west end), slide the view toward the point.
 */
function keepInView(m: L.Map, center: L.LatLng, point: L.LatLng, z: number): L.LatLng {
	const size = m.getSize();
	const c = m.project(center, z);
	const p = m.project(point, z);
	const halfX = Math.max(0, size.x / 2 - EDGE_MARGIN);
	const halfY = Math.max(0, size.y / 2 - EDGE_MARGIN);
	const x = Math.min(Math.max(c.x, p.x - halfX), p.x + halfX);
	const y = Math.min(Math.max(c.y, p.y - halfY), p.y + halfY);
	return x === c.x && y === c.y ? center : m.unproject(L.point(x, y), z);
}

/**
 * A map that flies to the given point and marks it, framing the card's area (e.g. the whole
 * country) when it has one. `revealed` switches to labelled tiles.
 */
export function MapView({
	lat,
	lng,
	zoom,
	bounds,
	revealed,
}: {
	lat: number;
	lng: number;
	zoom: number;
	bounds: string | null;
	revealed: boolean;
}) {
	const el = useRef<HTMLDivElement>(null);
	const map = useRef<L.Map | null>(null);
	const tiles = useRef<L.TileLayer | null>(null);
	const marker = useRef<L.CircleMarker | null>(null);

	useEffect(() => {
		if (!el.current) return;
		const m = L.map(el.current, { worldCopyJump: true }).setView([lat, lng], zoom);
		tiles.current = L.tileLayer(TILES, {
			attribution: ATTRIBUTION,
			subdomains: "abcd",
			maxZoom: 18,
		}).addTo(m);
		marker.current = L.circleMarker([lat, lng], {
			radius: 9,
			color: "#000",
			weight: 2,
			fillColor: "#e11d48",
			fillOpacity: 0.9,
		}).addTo(m);
		map.current = m;
		return () => {
			m.remove();
			map.current = null;
		};
	}, []); // eslint-disable-line react-hooks/exhaustive-deps

	useEffect(() => {
		const m = map.current;
		if (!m) return;
		marker.current?.setLatLng([lat, lng]);
		const frame = parseBounds(bounds, lat);
		if (frame) {
			const z = Math.max(MIN_FRAME_ZOOM, m.getBoundsZoom(frame, false, L.point(40, 40)));
			m.flyTo(keepInView(m, frame.getCenter(), L.latLng(lat, lng), z), z, { duration: 1.5 });
		} else m.flyTo([lat, lng], zoom, { duration: 1.5 });
	}, [lat, lng, zoom, bounds]);

	useEffect(() => {
		tiles.current?.setUrl(revealed ? LABELLED_TILES : TILES);
	}, [revealed]);

	return <div ref={el} className="w-full h-[55vh] border border-black mb-4" />;
}
