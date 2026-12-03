<script lang="ts">
  import { onMount } from 'svelte';
  import { modeCurrent } from '@skeletonlabs/skeleton';
  import { derived } from 'svelte/store';
  import {
    MapLibre,
    GeoJSON,
    FillLayer,
    LineLayer,
    CircleLayer,
    MapEvents,
    Marker,
    Popup
  } from 'svelte-maplibre';
  import type {
    ExpressionSpecification,
    LngLatLike,
    Map as MapLibreMap,
    MapMouseEvent
  } from 'maplibre-gl';
  import type { Feature, FeatureCollection, Position } from 'geojson';
  import tailwindColors from 'tailwindcss/colors';

  import { urnToTitle, regios } from '$lib/helpers';
  import type { PPMGeoJSONFeatureCollection, ResultMarker } from '$lib/types';
  import {
    centroidsHitByCut,
    loadCuts,
    saveCuts,
    splitRoom,
    type RoomCuts,
    type RoomFeature
  } from '$lib/roomSplits';

  export let geojson: PPMGeoJSONFeatureCollection;
  export let center: LngLatLike;
  export let zoom: number;
  export let showMarker: boolean = false;
  export let showRegios: boolean = false;
  export let showSegmentation: boolean = false;
  export let resultMarkers: ResultMarker[] = [];

  // Trimmed export of pompeii_segmentation/v3/rooms_v3_wgs84.geojson (see export_web.py)
  const segmentationURL = '/data/pompeii_rooms_v3.geojson';
  const segmentationColor: ExpressionSpecification = [
    'match',
    ['get', 'node_class'],
    'street',
    tailwindColors.slate[400],
    tailwindColors.amber[500]
  ];

  const colorMap: { [key in 'blue' | 'green' | 'yellow' | 'red']: string } = {
    blue: tailwindColors.blue[500],
    green: tailwindColors.green[500],
    yellow: tailwindColors.yellow[500],
    red: tailwindColors.red[500]
  };

  const style = derived(modeCurrent, ($isDarkMode) =>
    $isDarkMode
      ? 'https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json'
      : 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json'
  );

  let map: MapLibreMap | undefined;

  // ---- large rooms: the original quarters by default, or the user's own cuts (kept in localStorage) ----
  const originalColor = tailwindColors.rose[500];
  const pieceColor = tailwindColors.emerald[500];
  const crowdedColor = tailwindColors.orange[600]; // a part still holding more than one P-LOD centroid
  const blockedColor = tailwindColors.red[600];
  const SELECTABLE_LAYERS = ['segmentation-quarters', 'segmentation-pieces'];
  const SELECT_MIN_ZOOM = 17; // rooms are too small to pick out reliably below this
  let mapZoom = zoom;

  let segmentation: FeatureCollection | undefined;
  let splittableRooms = new globalThis.Map<number, RoomFeature>(); // node_id -> whole room
  let roomByParent = new globalThis.Map<number, number>(); // parent_room_id -> whole room node_id
  let originalParts = new globalThis.Map<number, number[]>(); // node_id -> P-LOD centroids in each quarter
  let cuts: RoomCuts = {};
  let selectedId: number | null = null;
  let draft: Position[] = [];
  let message = '';

  async function loadSegmentation() {
    const data: FeatureCollection = await (await fetch(segmentationURL)).json();
    const rooms = data.features.filter((f) => f.properties?.splittable) as RoomFeature[];
    splittableRooms = new globalThis.Map(rooms.map((r) => [r.properties.node_id, r]));
    roomByParent = new globalThis.Map(
      rooms.map((r) => [r.properties.parent_room_id, r.properties.node_id])
    );
    originalParts = new globalThis.Map();
    for (const f of data.features) {
      if (f.properties?.node_class !== 'room_quarter') continue;
      const id = roomByParent.get(f.properties.parent_room_id);
      if (id !== undefined)
        originalParts.set(id, [...(originalParts.get(id) ?? []), f.properties.centroids]);
    }
    segmentation = data;
  }
  $: if (showSegmentation && !segmentation && map) loadSegmentation();
  $: if (!showSegmentation) deselect();

  $: customIds = Object.keys(cuts).map(Number);
  $: customParents = customIds.map(
    (id) => splittableRooms.get(id)?.properties.parent_room_id ?? -1
  );
  $: pieces = {
    type: 'FeatureCollection',
    features: customIds.flatMap((id) => {
      const room = splittableRooms.get(id);
      return room ? splitRoom(room, cuts[id]) : [];
    })
  } satisfies FeatureCollection;
  $: selectedRoom = selectedId === null ? undefined : splittableRooms.get(selectedId);
  $: customizing = selectedId !== null && cuts[selectedId] !== undefined;
  // Double-click finishes a cut while drawing, and zooms otherwise.
  $: if (map) {
    if (customizing) map.doubleClickZoom.disable();
    else map.doubleClickZoom.enable();
  }
  $: selectedOriginal = selectedId === null ? [] : (originalParts.get(selectedId) ?? []);
  $: centroidPoints = {
    type: 'FeatureCollection',
    features: [...splittableRooms.values()].flatMap((room) =>
      (room.properties.plod_centroids ?? []).map(([lon, lat, name]) => ({
        type: 'Feature' as const,
        properties: { name },
        geometry: { type: 'Point' as const, coordinates: [lon, lat] }
      }))
    )
  } satisfies FeatureCollection;
  $: selectedCentroids = selectedRoom?.properties.plod_centroids?.length ?? 0;
  $: crowdedPieces = pieces.features.filter(
    (p) => p.properties.node_id === selectedId && p.properties.centroids > 1
  ).length;
  $: draftHits = selectedRoom && draft.length > 1 ? centroidsHitByCut(selectedRoom, draft) : [];
  $: draftFeatures = {
    type: 'FeatureCollection',
    features: [
      ...(draft.length > 1
        ? [
            {
              type: 'Feature',
              properties: {},
              geometry: { type: 'LineString', coordinates: draft }
            }
          ]
        : []),
      ...draft.map((p) => ({
        type: 'Feature',
        properties: {},
        geometry: { type: 'Point', coordinates: p }
      }))
    ] as Feature[]
  } satisfies FeatureCollection;

  function select(id: number) {
    selectedId = id;
    draft = [];
    message = '';
  }

  function deselect() {
    selectedId = null;
    draft = [];
    message = '';
  }

  // Selecting waits briefly, so a double-click over a large room still zooms instead of selecting it.
  let pendingSelect: ReturnType<typeof setTimeout> | undefined;

  function onMapClick(e: CustomEvent<MapMouseEvent>) {
    const { lngLat, point } = e.detail;
    if (!customizing) {
      // Not drawing: a click picks a large room (from its original quarters or its custom pieces).
      clearTimeout(pendingSelect);
      if (!map || map.getZoom() < SELECT_MIN_ZOOM) return;
      const hit = map.queryRenderedFeatures(point, { layers: SELECTABLE_LAYERS })[0];
      const id =
        hit?.properties.node_class === 'room_quarter'
          ? roomByParent.get(hit.properties.parent_room_id)
          : hit?.properties.node_id;
      if (id !== undefined) pendingSelect = setTimeout(() => select(id), 300);
      return;
    }
    // The two clicks of a double-click land on the same spot: record the point once.
    const last = draft.at(-1);
    if (last && map && map.project(last as [number, number]).dist(point) < 5) return;
    draft = [...draft, [lngLat.lng, lngLat.lat]];
    message = '';
  }

  function onMapDblclick() {
    if (customizing) applyCut();
    else clearTimeout(pendingSelect);
  }

  /** Swap the selected room's original quarters for the whole room, ready for the user's own cuts. */
  function customize() {
    if (selectedId === null) return;
    cuts = { ...cuts, [selectedId]: [] };
    saveCuts(cuts);
    message = '';
  }

  function applyCut() {
    if (!customizing || selectedId === null || !selectedRoom) return;
    if (draft.length < 2) {
      message = 'Click at least two points to draw a cut.';
      return;
    }
    const hits = centroidsHitByCut(selectedRoom, draft);
    if (hits.length) {
      message = `That cut passes through the centroid of ${hits.map((c) => c[2]).join(', ')}. Draw it so every centroid stays inside a piece.`;
      draft = [];
      return;
    }
    const existing = cuts[selectedId] ?? [];
    const before = splitRoom(selectedRoom, existing).length;
    const after = splitRoom(selectedRoom, [...existing, draft]).length;
    if (after <= before) {
      message = 'That cut does not divide the room. Draw it across the room, from wall to wall.';
      draft = [];
      return;
    }
    cuts = { ...cuts, [selectedId]: [...existing, draft] };
    saveCuts(cuts);
    draft = [];
    message = '';
  }

  function undoCut() {
    if (selectedId === null || !cuts[selectedId]?.length) return;
    cuts = { ...cuts, [selectedId]: cuts[selectedId].slice(0, -1) };
    saveCuts(cuts);
  }

  function restoreOriginal() {
    if (selectedId === null) return;
    cuts = { ...cuts };
    delete cuts[selectedId];
    saveCuts(cuts);
    draft = [];
    message = '';
  }

  function restoreAll() {
    if (!confirm('Return every room you customized to its original segmentation?')) return;
    cuts = {};
    saveCuts(cuts);
  }

  function onKeydown(e: KeyboardEvent) {
    if (selectedId === null || (e.target as HTMLElement).closest('input, textarea')) return;
    if (e.key === 'Enter' && customizing) applyCut();
    else if (e.key === 'Escape') {
      if (draft.length) draft = [];
      else deselect();
    }
  }

  const reset = () => {
    map?.resize();
    map?.setCenter(center);
    map?.setZoom(zoom);
  };
  onMount(() => {
    reset();
    cuts = loadCuts();
  });
</script>

<svelte:window on:keydown={onKeydown} />

<div class="relative h-full w-full">
  <MapLibre
    bind:map
    on:resize={reset}
    style={$style}
    {center}
    {zoom}
    minZoom={14}
    maxZoom={20}
    class="map"
    standardControls
  >
    {#if showSegmentation && segmentation}
      <MapEvents
        on:click={onMapClick}
        on:dblclick={onMapDblclick}
        on:zoomend={() => (mapZoom = map?.getZoom() ?? mapZoom)}
      />
      <GeoJSON data={segmentation}>
        <FillLayer
          filter={[
            'all',
            ['!', ['has', 'splittable']],
            ['!=', ['get', 'node_class'], 'room_quarter']
          ]}
          paint={{
            'fill-color': segmentationColor,
            'fill-opacity': 0.25
          }}
        />
        <LineLayer
          filter={[
            'all',
            ['!', ['has', 'splittable']],
            ['!=', ['get', 'node_class'], 'room_quarter']
          ]}
          paint={{
            'line-color': segmentationColor,
            'line-width': ['interpolate', ['linear'], ['zoom'], 14, 0.3, 18, 1.5]
          }}
        />
        <!-- Large rooms' original quarters; hidden for rooms the user customized (their pieces are drawn instead) -->
        <FillLayer
          id="segmentation-quarters"
          filter={[
            'all',
            ['==', ['get', 'node_class'], 'room_quarter'],
            ['!', ['in', ['get', 'parent_room_id'], ['literal', customParents]]]
          ]}
          hoverCursor={!customizing && mapZoom >= SELECT_MIN_ZOOM ? 'pointer' : undefined}
          paint={{
            'fill-color': ['case', ['>', ['get', 'centroids'], 1], crowdedColor, originalColor],
            'fill-opacity': 0.3
          }}
        />
        <LineLayer
          filter={[
            'all',
            ['==', ['get', 'node_class'], 'room_quarter'],
            ['!', ['in', ['get', 'parent_room_id'], ['literal', customParents]]]
          ]}
          paint={{
            'line-color': ['case', ['>', ['get', 'centroids'], 1], crowdedColor, originalColor],
            'line-width': ['interpolate', ['linear'], ['zoom'], 14, 0.5, 18, 2]
          }}
        />
      </GeoJSON>
      <GeoJSON data={pieces}>
        <FillLayer
          id="segmentation-pieces"
          hoverCursor={!customizing && mapZoom >= SELECT_MIN_ZOOM ? 'pointer' : undefined}
          paint={{
            'fill-color': ['case', ['>', ['get', 'centroids'], 1], crowdedColor, pieceColor],
            'fill-opacity': 0.3
          }}
        />
        <LineLayer
          paint={{
            'line-color': ['case', ['>', ['get', 'centroids'], 1], crowdedColor, pieceColor],
            'line-width': ['interpolate', ['linear'], ['zoom'], 14, 0.5, 18, 2]
          }}
        />
      </GeoJSON>
      <!-- P-LOD room centroids inside the large rooms: cuts must not pass through them -->
      <GeoJSON data={centroidPoints}>
        <CircleLayer
          minzoom={16}
          paint={{
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 16, 2, 19, 5],
            'circle-color': tailwindColors.slate[900],
            'circle-stroke-color': tailwindColors.white,
            'circle-stroke-width': 1.5
          }}
        />
      </GeoJSON>
      {#if selectedRoom}
        <GeoJSON data={selectedRoom}>
          <LineLayer paint={{ 'line-color': tailwindColors.white, 'line-width': 3 }} />
        </GeoJSON>
        <GeoJSON data={draftFeatures}>
          <LineLayer
            filter={['==', ['geometry-type'], 'LineString']}
            paint={{
              'line-color': draftHits.length ? blockedColor : tailwindColors.white,
              'line-width': 2,
              'line-dasharray': [2, 1]
            }}
          />
          <CircleLayer
            filter={['==', ['geometry-type'], 'Point']}
            paint={{
              'circle-radius': 4,
              'circle-color': tailwindColors.white,
              'circle-stroke-color': originalColor,
              'circle-stroke-width': 2
            }}
          />
        </GeoJSON>
      {/if}
    {/if}

    {#if showRegios}
      <GeoJSON data={regios}>
        <FillLayer
          paint={{
            'fill-color': colorMap['blue'],
            'fill-opacity': 0.2
          }}
        />
        <LineLayer
          paint={{
            'line-color': colorMap['blue'],
            'line-width': 3
          }}
        />
      </GeoJSON>
    {/if}
    {#each resultMarkers as marker (marker.name)}
      <Marker lngLat={marker.lngLat}>
        <div class="rounded-full bg-primary-500 px-2 py-1 text-xs font-bold text-white shadow">
          {marker.items.length}
        </div>
        <Popup offset={[0, -10]}>
          <div class="text-lg font-bold text-primary-500">{marker.name}</div>
          <div class="mb-2 text-xs opacity-75">
            {marker.lngLat[1].toFixed(6)}, {marker.lngLat[0].toFixed(6)}
          </div>
          <ul class="list-inside list-disc space-y-1">
            {#each marker.items as item}
              <li class="text-sm">
                <a href={`#result-${item.id}`} class="text-tertiary-600 hover:text-tertiary-700">
                  {item.label}
                </a>
              </li>
            {/each}
          </ul>
        </Popup>
      </Marker>
    {/each}

    {#each geojson.features as feature}
      {#if feature}
        <GeoJSON data={feature}>
          <FillLayer
            paint={{
              'fill-color': colorMap[feature.properties.color],
              'fill-opacity': 0.2 * (showMarker ? feature.properties.ppmItemIDs.length : 1)
            }}
          />
          <LineLayer
            paint={{
              'line-color': colorMap[feature.properties.color],
              'line-width': 3
            }}
          />
          {#if showMarker}
            <Marker lngLat={feature.properties.centroid}>
              {#if feature.properties.ppmItemIDs.length === 1}
                <div class="rounded-full bg-primary-400 p-1">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="18"
                    height="18"
                    viewBox="6 2 16 20"
                  >
                    <path
                      fill="currentColor"
                      d="M14 11.5A2.5 2.5 0 0 0 16.5 9A2.5 2.5 0 0 0 14 6.5A2.5 2.5 0 0 0 11.5 9a2.5 2.5 0 0 0 2.5 2.5M14 2c3.86 0 7 3.13 7 7c0 5.25-7 13-7 13S7 14.25 7 9a7 7 0 0 1 7-7"
                    />
                  </svg>
                </div>
              {:else}
                <div class="rounded-full bg-primary-600 p-1">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                  >
                    <path
                      fill="currentColor"
                      d="M14 11.5A2.5 2.5 0 0 0 16.5 9A2.5 2.5 0 0 0 14 6.5A2.5 2.5 0 0 0 11.5 9a2.5 2.5 0 0 0 2.5 2.5M14 2c3.86 0 7 3.13 7 7c0 5.25-7 13-7 13S7 14.25 7 9a7 7 0 0 1 7-7M5 9c0 4.5 5.08 10.66 6 11.81L10 22S3 14.25 3 9c0-3.17 2.11-5.85 5-6.71C6.16 3.94 5 6.33 5 9Z"
                    />
                  </svg>
                </div>
              {/if}
              <Popup offset={[0, -10]}>
                <div class="mb-2 text-lg font-bold text-primary-500">
                  {urnToTitle(feature.properties.title)}
                </div>
                <ul class="list-inside list-disc space-y-1 text-tertiary-500">
                  {#each feature.properties.ppmItemIDs as itemID}
                    <li class="text-sm">
                      <a href={`/item/${itemID}`} class="text-tertiary-600 hover:text-tertiary-700">
                        Volume {parseInt(itemID.split('_')[1])}, Page {parseInt(
                          itemID.split('_')[3]
                        )}
                        (Image {parseInt(itemID.split('_')[5])})
                      </a>
                    </li>
                  {/each}
                </ul>
              </Popup>
            </Marker>
          {/if}
        </GeoJSON>
      {/if}
    {/each}
  </MapLibre>

  {#if showSegmentation && segmentation}
    <div
      class="card absolute right-2 top-2 z-10 max-w-xs space-y-2 p-3 text-sm shadow-lg"
      role="region"
      aria-label="Large room segmentation"
    >
      {#if selectedId === null}
        <p>
          <span class="font-bold" style:color={originalColor}>Large rooms</span> show their original
          segmentation. {mapZoom >= SELECT_MIN_ZOOM ? 'Click one' : 'Zoom in and click one'} to keep
          it or draw your own.
        </p>
        {#if customIds.length}
          <p class="opacity-75">
            {customIds.length} room{customIds.length === 1 ? '' : 's'} customized in this browser.
            <button class="underline" on:click={restoreAll}>Restore all to original</button>
          </p>
        {/if}
      {:else if !customizing}
        <p class="font-bold">
          Room {selectedId}
          {#if selectedRoom?.properties.area_m2}
            <span class="font-normal opacity-75"
              >({Math.round(selectedRoom.properties.area_m2)} m²)</span
            >
          {/if}
        </p>
        <p>
          Original segmentation: {selectedOriginal.length} parts.
          {#if selectedOriginal.some((n) => n > 1)}
            <span style:color={crowdedColor}
              >{selectedOriginal.filter((n) => n > 1).length} of them
              {selectedOriginal.filter((n) => n > 1).length === 1 ? 'holds' : 'hold'} more than one P-LOD
              room centroid.</span
            >
          {/if}
        </p>
        <p class="opacity-75">Keep it, or replace it with your own cuts.</p>
        <div class="flex flex-wrap gap-1">
          <button class="variant-filled-primary btn btn-sm" on:click={customize}>Customize</button>
          <button class="variant-soft btn btn-sm" on:click={deselect}>Keep original</button>
        </div>
      {:else}
        <p class="font-bold">
          Customizing room {selectedId}
          {#if selectedRoom?.properties.area_m2}
            <span class="font-normal opacity-75"
              >({Math.round(selectedRoom.properties.area_m2)} m²)</span
            >
          {/if}
        </p>
        <p class="opacity-75">
          Click points across the room, then double-click or press Enter to cut. Esc clears the
          line.
        </p>
        <p>
          {#if selectedCentroids === 0}
            No P-LOD room centroids in this room.
          {:else if selectedId !== null && !cuts[selectedId]?.length}
            Holds {selectedCentroids} P-LOD room centroid{selectedCentroids === 1 ? '' : 's'} (dots).
            {#if selectedCentroids > 1}Cut it so each piece holds at most one; cuts may not cross a
              centroid.{/if}
          {:else if crowdedPieces}
            <span style:color={crowdedColor}
              >{crowdedPieces} piece{crowdedPieces === 1 ? '' : 's'} still
              {crowdedPieces === 1 ? 'holds' : 'hold'} more than one centroid.</span
            >
          {:else}
            <span style:color={pieceColor}>Each piece holds at most one centroid.</span>
          {/if}
        </p>
        {#if message}<p class="text-error-500">{message}</p>{/if}
        <div class="flex flex-wrap gap-1">
          <button
            class="variant-filled-primary btn btn-sm"
            disabled={draft.length < 2}
            on:click={applyCut}
          >
            Cut
          </button>
          <button
            class="variant-soft btn btn-sm"
            disabled={!cuts[selectedId]?.length}
            on:click={undoCut}
          >
            Undo cut
          </button>
          <button class="variant-soft btn btn-sm" on:click={restoreOriginal}>
            Restore original
          </button>
          <button class="variant-soft btn btn-sm" on:click={deselect}>Done</button>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  :global(.map) {
    height: 100%;
    width: 100%;
    font-family: inherit;
  }
</style>
