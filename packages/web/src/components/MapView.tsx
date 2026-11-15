import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useEffect, useRef } from "react";

/** Tiles without place names, so the map doesn't give the answer away. */
const TILES = "https://{s}.basemaps.cartocdn.com/light_nolabels/{z}/{x}/{y}{r}.png";
const LABELLED_TILES = "https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png";
const ATTRIBUTION =
	'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>';

/** A map that flies to the given point and marks it. `revealed` switches to labelled tiles. */
export function MapView({
	lat,
	lng,
	zoom,
	revealed,
}: {
	lat: number;
	lng: number;
	zoom: number;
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
		marker.current?.setLatLng([lat, lng]);
		map.current?.flyTo([lat, lng], zoom, { duration: 1.5 });
	}, [lat, lng, zoom]);

	useEffect(() => {
		tiles.current?.setUrl(revealed ? LABELLED_TILES : TILES);
	}, [revealed]);

	return <div ref={el} className="w-full h-[420px] border border-black mb-4" />;
}
