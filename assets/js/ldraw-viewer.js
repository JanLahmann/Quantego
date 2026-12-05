import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LDrawLoader } from 'three/addons/loaders/LDrawLoader.js';

// <model-viewer> powers "view in your room" AR. It's only pulled in the first
// time a user opens AR, so the homepage never pays for it up front.
let modelViewerPromise = null;
function ensureModelViewer() {
  return modelViewerPromise ||
    ( modelViewerPromise = import( 'https://cdn.jsdelivr.net/npm/@google/model-viewer@3.5.0/dist/model-viewer.min.js' ) );
}

function viewerButton( label, onClick ) {
  const btn = document.createElement( 'button' );
  btn.type = 'button';
  btn.className = 'viewer-btn';
  btn.textContent = label;
  btn.addEventListener( 'click', onClick );
  return btn;
}

// Building step of an object = step of its nearest ancestor that carries one.
function buildingStepOf( obj ) {
  for ( let n = obj; n; n = n.parent ) {
    if ( n.userData && n.userData.buildingStep !== undefined ) return n.userData.buildingStep;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// MPD metadata. The packed .mpd files Studio exports carry everything we need
// for part identification and step captions as plain text: `0 !COLOUR` rows
// (name + hex per colour code), a description line after each `0 FILE x.dat`
// part block, and `0 STUDIOSTEPDESC` captions in the main model. One extra
// fetch per model; the browser serves it from cache since the loader just
// downloaded the same URL.

const metaCache = new Map();

function loadMeta( url ) {
  if ( ! metaCache.has( url ) ) {
    metaCache.set( url, fetch( url )
      .then( r => r.ok ? r.text() : '' )
      .then( parseMeta )
      .catch( () => parseMeta( '' ) ) );
  }
  return metaCache.get( url );
}

function parseMeta( text ) {
  const colors = {}; // colour code -> { name, hex }
  const parts = {}; // lowercased basename ("3001.dat") -> description
  const captions = []; // main-model step index -> Studio step description
  const lines = text.split( '\n' );

  let inMain = true; // the main model is the implicit block before the first 0 FILE
  let awaitDesc = null; // part file waiting for its description line
  let spanDesc = null; // first STUDIOSTEPDESC seen in the current step span
  let spanHasBricks = false;

  for ( let raw of lines ) {
    const line = raw.trim();
    const m = line.match( /^0 !COLOUR\s+(\S+)\s+CODE\s+(\d+)\s+VALUE\s+(#[0-9A-Fa-f]{6})/ );
    if ( m ) { colors[ m[ 2 ] ] = { name: m[ 1 ].replace( /_/g, ' ' ), hex: m[ 3 ] }; continue; }

    if ( line.startsWith( '0 FILE ' ) ) {
      inMain = false;
      const f = line.slice( 7 ).trim().toLowerCase().replace( /\.dat copy.*$/, '.dat' ); // Studio flexible copies
      awaitDesc = /\.dat$/.test( f ) ? f.split( '/' ).pop() : null;
      continue;
    }
    if ( awaitDesc && line.startsWith( '0 ' ) ) {
      const desc = line.slice( 2 ).trim();
      const d = desc.replace( / Copy( \d+)?$/, '' ); // Studio flexible copies: "Hose, Soft Axle 12L Copy"
      if ( d && ! d.startsWith( '!' ) && ! /^(Name|Author):/i.test( d ) && ! /^\S+$/.test( d ) ) parts[ awaitDesc ] = d.replace( / {2,}/g, ' ' );
      awaitDesc = null;
      continue;
    }

    if ( ! inMain ) continue;
    if ( line.startsWith( '0 STUDIOSTEPDESC ' ) ) {
      if ( spanDesc === null ) spanDesc = line.slice( 17 ).trim();
    } else if ( /^0 STEP\s*$/.test( line ) ) {
      captions.push( spanDesc );
      spanDesc = null;
      spanHasBricks = false;
    } else if ( line.startsWith( '1 ' ) ) {
      spanHasBricks = true;
    }
  }
  if ( spanHasBricks || spanDesc !== null ) captions.push( spanDesc ); // trailing step with no 0 STEP terminator

  // Alias parts ("~Moved to 64567a") borrow their target's description.
  for ( const [ f, d ] of Object.entries( parts ) ) {
    const m = d.match( /^~Moved to (\S+)/i );
    if ( m ) parts[ f ] = parts[ m[ 1 ].toLowerCase() + '.dat' ] || d;
  }

  return { colors, parts, captions };
}

// One LEGO part = one group. LDrawLoader nests a group per referenced file, so
// an alias (577b -> 64567a), a part built from other parts (2460, 67329) or a
// Studio flexible part (27965: two end pieces plus a generated hose) would
// otherwise count as several bricks. Moves every mesh and line onto its
// outermost part group; Studio's "27965.dat copy 3" takes the plain name.
const PART_FILE = /\.dat( copy.*)?$/i;
function mergePartGroups( root ) {
  root.updateMatrixWorld( true );
  const tops = [];
  root.traverse( o => {
    if ( ! o.isGroup || ! PART_FILE.test( o.name || '' ) ) return;
    for ( let a = o.parent; a && a !== root; a = a.parent ) if ( a.isGroup && PART_FILE.test( a.name || '' ) ) return;
    tops.push( o );
  } );
  for ( const top of tops ) {
    const leaves = [];
    top.traverse( c => { if ( c.parent !== top && ( c.isMesh || c.isLineSegments || c.isLine ) ) leaves.push( c ); } );
    for ( const c of leaves ) top.attach( c );
    top.name = top.name.replace( /\.dat copy.*$/i, '.dat' );
  }
}

function titleCase( s ) {
  return s.replace( /\w\S*/g, w => w[ 0 ].toUpperCase() + w.slice( 1 ) );
}

// ---------------------------------------------------------------------------
// Deep links: #v=<model>&cp=<camera>&ct=<target>&s=<step> restores a shared
// viewpoint (and optionally a build step) in the matching viewer.

function parseShareHash() {
  const h = location.hash.replace( /^#/, '' );
  if ( ! h.includes( 'v=' ) ) return null;
  const q = new URLSearchParams( h );
  const vec = s => {
    const a = ( s || '' ).split( ',' ).map( Number );
    return a.length === 3 && a.every( isFinite ) ? a : null;
  };
  const out = { v: q.get( 'v' ), cp: vec( q.get( 'cp' ) ), ct: vec( q.get( 'ct' ) ) };
  const s = q.get( 's' );
  out.s = s !== null && isFinite( + s ) ? + s : null;
  return out.v ? out : null;
}

const pendingShare = parseShareHash();

// ---------------------------------------------------------------------------
// "Anatomy of a quantum computer" tour content, keyed by model slug (the model
// file's basename). Every stop anchors to actual bricks so the dot stays glued to
// its component while the model rotates: `group` matches a named Studio
// submodel, `color` matches LDraw colour codes (checked along the whole
// ancestor chain, so alias parts count), both filters combine, and `pick`
// narrows the match to one region ('side' = outermost brick, 'top'/'bottom' =
// highest/lowest brick, 'mid' = the middle height band). `at` (normalised
// bounding-box coordinates) is only a last-resort fallback. Stops marked
// `reveal: true` sit deep inside the model: while such a stop is open, every
// brick that is not part of it fades to near-transparent, so the component
// shows through the bricks that are in the way.

const ANATOMY = {
  'quantego-one': [
    { title: 'Glass enclosure', color: [ '47' ], pick: 'side', at: [ 0.04, 0.62, 0.5 ], body: 'The real IBM Quantum System One is encased in a 2.7 m cube of half-inch borosilicate glass. The case shields the machine from dust, temperature swings and curious hands — while putting it on display like a museum piece.' },
    { title: 'Cryostat', color: [ '15' ], pick: 'mid', at: [ 0.5, 0.55, 0.5 ], body: 'The white cylinder is the cryostat: a dilution refrigerator that chills the hardware to about 15 millikelvin — colder than outer space — so the fragile quantum states of the qubits survive.' },
    { title: 'Quantum processor', color: [ '15' ], pick: 'bottom', at: [ 0.5, 0.3, 0.5 ], body: 'The quantum chip itself stays invisible: it hangs inside the cryostat, at its very bottom, and is only a bit larger than a coin. IBM Quantum System One started with a 27-qubit Falcon processor; newer installations carry 127-qubit Eagle and even 156-qubit Heron chips.' },
    { title: 'Control rack', color: [ '0' ], pick: 'mid', at: [ 0.85, 0.4, 0.15 ], body: 'The black wall stands in for the racks of classical control electronics: they fire precisely timed microwave pulses at the qubits to run a circuit, then read the answers back out.' },
  ],
  'quantego-two': [
    { title: 'Modular walls', group: 'wall', at: [ 0.1, 0.55, 0.5 ], body: 'IBM Quantum System Two is modular: instead of one sealed glass cube, standardised units can be combined, serviced and extended — a design made to grow.' },
    { title: 'Cryostat', group: 'cryostat', pick: 'top', at: [ 0.5, 0.7, 0.5 ], body: 'The chamber in the middle is the cryostat: a larger cryogenic platform that can host multiple quantum processors side by side — the first System Two runs IBM Quantum Heron chips. This model leaves it open so you can see the chandelier; in the real machine it is sealed shut.' },
    { title: 'Quantum chandelier', group: 'cryostat', color: [ '297', '15' ], at: [ 0.5, 0.45, 0.5 ], body: 'The golden stages and rods hanging inside are the "chandelier" that carries the qubits down to ~15 millikelvin — and it flashes whenever you run a circuit in the simulator below.' },
    { title: 'Control electronics', group: 'rack', pick: 'side', at: [ 0.85, 0.35, 0.5 ], body: 'Third-generation control electronics orchestrate microwave pulses across all processors in the system and stream the results to classical computers.' },
  ],
  'quantego-two-1024': [
    { title: 'Base', group: 'base', at: [ 0.5, 0.05, 0.5 ], body: 'The machine stands on a raised base — a reminder that much of a quantum data centre\'s engineering, like power feeds, cabling and vibration isolation, stays out of sight.' },
    { title: 'Glass shell', color: [ '47' ], pick: 'side', at: [ 0.9, 0.6, 0.5 ], body: 'The transparent shell is this LEGO model\'s own flourish: the real System Two hides its interior behind closed modular panels, but the model turns the machine into an exhibit you can look into.' },
    { title: 'Cryogenic chandelier', group: 'chandelier', reveal: true, at: [ 0.5, 0.55, 0.5 ], body: 'Inside the cryostat hangs the "chandelier": gold-plated stages, each roughly ten times colder than the one above, stepping down from room temperature to ~15 millikelvin at the quantum chip.' },
    { title: 'Cryogenic rack', group: 'cryo rack', reveal: true, at: [ 0.4, 0.4, 0.5 ], body: 'Built into the wall behind the system sits the cryogenic rack: the pumps, valves and helium plumbing that keep the dilution refrigerator cold around the clock.' },
    { title: 'Server rack', group: 'server rack', reveal: true, at: [ 0.6, 0.4, 0.5 ], body: 'Quantum computers are hybrids: classical servers prepare every circuit that runs and collect every shot that is measured. The compact rack here is a stand-in — a real installation devotes far more classical hardware to the job.' },
    { title: 'Cooling lines', group: 'rope', reveal: true, at: [ 0.5, 0.6, 0.5 ], body: 'The flexible lines snaking into the machine belong to the cooling system: they carry the helium mixture that keeps the cryostat at millikelvin temperatures. The microwave cabling that talks to the qubits runs deep inside, along the chandelier.' },
    { title: 'Service wings', group: 'wing', pick: 'side', at: [ 0.15, 0.5, 0.5 ], body: 'The wings around the core give technicians access to wiring and cryogenics — and the modular design means future System Twos can dock additional units side by side.' },
  ],
};

// The 1080-brick model and the Mini share the 1024 model's chandelier, rack
// and wing stops; their own submodels are named the same way in Studio.
{
  const stop = title => ANATOMY[ 'quantego-two-1024' ].find( s => s.title === title );
  const floor = { title: 'Floor', color: [ '0', '15' ], pick: 'side', at: [ 0.5, 0.05, 0.5 ], body: 'The machine stands on a raised floor: power feeds, cabling and vibration isolation, much of a quantum data center\'s engineering, stay out of sight beneath it.' };
  ANATOMY[ 'quantego-two-1080' ] = [
    floor,
    { ...stop( 'Cryogenic chandelier' ), body: 'Behind the open doors hang three "chandeliers": gold-plated stages, each roughly ten times colder than the one above, stepping down from room temperature to ~15 millikelvin at the quantum chip. The first System Two runs three IBM Quantum Heron processors side by side.' },
    stop( 'Cryogenic rack' ),
    { title: 'Cooling lines', group: 'tube', pick: 'top', at: [ 0.5, 0.9, 0.5 ], body: 'The silver pipes overhead belong to the cooling system: they carry the helium mixture between the cryogenic racks and the cryostats. The microwave cabling that talks to the qubits runs deep inside, along the chandeliers.' },
    stop( 'Service wings' ),
  ];
  ANATOMY[ 'quantego-two-mini' ] = [
    floor,
    { ...stop( 'Cryogenic chandelier' ), body: 'Even at 134 bricks, the cryostat is open: inside hangs the gold "chandelier" whose stages step down from room temperature to ~15 millikelvin at the quantum chip.' },
    { title: 'Cryogenic rack', color: [ '72' ], pick: 'side', at: [ 0.9, 0.4, 0.5 ], body: 'The dark wall stands in for the cryogenic racks: the pumps, valves and helium plumbing that keep the dilution refrigerators cold around the clock.' },
    { title: 'Cooling lines', color: [ '80' ], pick: 'top', at: [ 0.6, 0.9, 0.5 ], body: 'The silver bars on top are the cooling lines that link the racks to the cryostat.' },
    { ...stop( 'Service wings' ), body: 'The wings around the core give technicians access to wiring and cryogenics. In the real System Two they are modules that can be combined and extended.' },
  ];
}

// ---------------------------------------------------------------------------
// The superposition easter egg overlays two *different* machines — System One
// and System Two, ghosted into one image — and measuring collapses to either.

const TWIN = {
  'quantego-two': { slug: 'quantego-one', self: 'System Two', twin: 'System One' },
};

// The twin model is loaded once, prepared (upright, centred on the origin,
// size cached) and shared; each superposition clones it.
const twinCache = new Map();

function loadTwin( url ) {
  if ( ! twinCache.has( url ) ) {
    twinCache.set( url, new Promise( ( resolve, reject ) => {
      new LDrawLoader().load( url, g => {
        g.rotation.x = Math.PI; // LDraw is Y-down
        g.updateMatrixWorld( true );
        const box = new THREE.Box3().setFromObject( g );
        const size = box.getSize( new THREE.Vector3() );
        g.position.sub( box.getCenter( new THREE.Vector3() ) );
        g.userData.size = size;
        g.userData.maxDim = Math.max( size.x, size.y, size.z );
        resolve( g );
      }, undefined, reject );
    } ) );
  }
  return twinCache.get( url );
}

function createViewer( container, modelUrl ) {

  const renderer = new THREE.WebGLRenderer( { antialias: true, alpha: true } );
  renderer.setPixelRatio( Math.min( window.devicePixelRatio, 2 ) );
  renderer.setSize( container.clientWidth, container.clientHeight );
  container.appendChild( renderer.domElement );

  const scene = new THREE.Scene();

  const camera = new THREE.PerspectiveCamera( 45, container.clientWidth / container.clientHeight, 1, 1e5 );
  camera.position.set( 200, 150, 250 );

  scene.add( new THREE.HemisphereLight( 0xffffff, 0x4a5a6a, 2.4 ) );
  const dir = new THREE.DirectionalLight( 0xffffff, 2.0 );
  dir.position.set( 1, 1.6, 1.2 );
  scene.add( dir );

  const controls = new OrbitControls( camera, renderer.domElement );
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = false;
  controls.autoRotateSpeed = 1.2;

  // A gesture only counts as "the user adjusted the view" when the camera
  // actually moved — a plain click (identify, measure) must not count.
  let gestureFrom = null;
  controls.addEventListener( 'start', () => {
    gestureFrom = { p: camera.position.clone(), t: controls.target.clone() };
  } );
  controls.addEventListener( 'end', () => {
    if ( ! gestureFrom ) return;
    const moved = camera.position.distanceTo( gestureFrom.p ) + controls.target.distanceTo( gestureFrom.t );
    if ( moved > modelMaxDim * 0.01 ) viewAdjusted = true;
    gestureFrom = null;
  } );

  // Build animation style: 'fall' = bricks drop into place; 'reveal' = plain pop-in.
  const BUILD_STYLE = 'fall';

  // Honour the OS "reduce motion" setting: no auto-spin, no auto-play, no drop.
  const reduceMotion = window.matchMedia && window.matchMedia( '(prefers-reduced-motion: reduce)' ).matches;

  // "quantego-two" from /assets/models/quantego-two.mpd.txt. The models carry a
  // .txt suffix so GitHub Pages serves them gzipped (3.4 MB -> 0.5 MB for 1024).
  const slug = ( modelUrl.match( /([^/.]+)(\.[a-z]+)+$/i ) || [] )[ 1 ] || modelUrl;

  // The dedicated superposition viewer (data-superposition): it auto-enters
  // the superposed state instead of playing the build animation, carries the
  // 0/1 button, and skips the tour — the section around it tells the story.
  const isPsiViewer = container.dataset.superposition !== undefined;

  let model = null;
  let modelMaxDim = 100;
  let modelSizeY = 100; // model height; the superposition twin stands on the same ground
  let brickGroups = null; // cached per-brick groups with rest/explode data
  let buildAnim = null; // active falling-bricks animation state, or null
  let hasAutoPlayed = false;
  let explodeFactor = 0; // current radial spread, 0 = assembled
  let explodeTarget = 0; // where it's easing toward
  let exploded = false;
  let explodeBtn = null;
  let scrubber = null; // range input that tracks / seeks build progress
  let playBtn = null; // play / pause toggle for the build animation
  let modeBtns = null; // { bricks, steps } — play-mode segmented control
  let stepBtns = null; // { prev, next } — the ‹ › buttons; tooltips follow the play mode
  let restartAt = null; // timestamp to auto-replay at (endless loop), or null
  let visible = false; // in-viewport flag; set by the IntersectionObserver
  let homeView = null; // the initial camera framing, restored before a circuit-run flash
  let viewAdjusted = false; // the user rotated/zoomed deliberately; don't override their view
  let playMode = 'bricks'; // '▶' granularity: 'bricks' (falling bricks) or 'steps' (instructions)
  let stepPlayer = null; // { nextAt } — auto-advance through building steps, or null
  let pulseFx = null; // { mats, base, start, dur } — throbbing chandelier glow, or null
  const STEP_PLAY_MS = 1300; // ms per building step while playing in 'steps' mode

  let meta = null; // parsed MPD metadata (colours, part names, step captions)
  loadMeta( modelUrl ).then( m => { meta = m; } );

  // Step-through instruction mode
  let stepMode = false;
  let curStep = 0;
  let curBrick = null; // brick-granularity cursor (index in build order) while ‹ › step per brick, or null
  let numSteps = 1;
  let stepNames = null; // per-step caption derived from submodel names, lazy
  let statusLabel = null; // shared label: brick counter while playing, step while stepping
  let stepFlash = null; // { restore } — this step's soft highlight on its new bricks
  let stepParts = null; // per-step parts callout element

  // Part identification / highlight
  const highlightMats = new Map(); // original material -> Map( color -> emissive clone )
  const hlActive = new Map(); // mesh -> { count, orig }: refcounted live highlights
  let flashRestore = null; // pending restore for a click-flash
  let chip = null; // part-info card
  let chipTimer = null;

  // Parts list panel
  let partsPanel = null;
  let partsSelected = null; // { key, restore } for the highlighted lot

  // Anatomy tour
  let tour = null; // { spots, dotsEl, card, open, idx }
  let camTween = null; // active camera fly-to, or null

  // Superposition easter egg
  let ghost = null; // { copy, matsA, matsB, lines, origByMesh, phase, collapsing }
  let psiHint = null;
  let psiHintTimer = 0; // the hint fades out on its own after a few seconds
  let psiBtn = null; // the 0/1 button; ripples again after each measurement

  const LOOP_DELAY = 3000; // ms to hold the finished model before looping
  let running = false;

  const isMine = ! isPsiViewer && pendingShare && pendingShare.v === slug ? pendingShare : null;
  if ( isMine ) hasAutoPlayed = true; // a shared view takes precedence over autoplay

  const loader = new LDrawLoader();
  // smoothNormals looks nicer but is ~15x slower to parse (≈12 s vs <1 s on the
  // 1024-brick model). Heavy models opt out via data-smooth-normals="false" to
  // avoid a multi-second main-thread freeze on load.
  loader.smoothNormals = container.dataset.smoothNormals !== 'false';
  container.classList.add( 'is-loading' );

  loader.load( modelUrl, onLoad, undefined, onError );

  function onError( err ) {
    container.classList.remove( 'is-loading' );
    container.classList.add( 'has-error' );
    console.error( 'LDraw load failed for', modelUrl, err );
  }

  function onLoad( group ) {
    container.classList.remove( 'is-loading' );
    model = group;
    mergePartGroups( model );
    numSteps = Math.max( 1, model.userData.numBuildingSteps || 1 );

    // LDraw space is Y-down; flip so the model is upright.
    model.rotation.x = Math.PI;

    // Recenter on origin and frame the camera to fit.
    const box = new THREE.Box3().setFromObject( model );
    const size = box.getSize( new THREE.Vector3() );
    const center = box.getCenter( new THREE.Vector3() );
    model.position.sub( center );
    scene.add( model );

    const maxDim = Math.max( size.x, size.y, size.z );
    modelMaxDim = maxDim;
    modelSizeY = size.y;
    const dist = ( maxDim / 2 ) / Math.tan( ( camera.fov / 2 ) * Math.PI / 180 ) * 1.6;
    camera.position.set( dist * 0.85, dist * 0.55, dist );
    camera.near = maxDim / 100;
    camera.far = maxDim * 100;
    camera.updateProjectionMatrix();
    controls.target.set( 0, 0, 0 );
    controls.update();
    homeView = { p: camera.position.clone(), t: controls.target.clone() };

    addContactShadow( size );
    addControls();

    // Gentle auto-spin on the finished model (unless the user prefers no motion).
    controls.autoRotate = ! reduceMotion;

    if ( isMine ) applySharedView();
    maybeAutoPlay();
  }

  function applySharedView() {
    if ( isMine.cp ) camera.position.fromArray( isMine.cp );
    if ( isMine.ct ) controls.target.fromArray( isMine.ct );
    controls.update();
    controls.autoRotate = false;
    if ( isMine.s !== null ) enterStepMode( isMine.s );
    setTimeout( () => container.scrollIntoView( { block: 'center', behavior: 'smooth' } ), 100 );
  }

  // A soft blob shadow on the ground so the model doesn't look like it floats.
  // Cheap CanvasTexture sprite — no per-frame shadow-map cost (matters on the 1024).
  function addContactShadow( size ) {
    const c = document.createElement( 'canvas' );
    c.width = c.height = 256;
    const ctx = c.getContext( '2d' );
    const g = ctx.createRadialGradient( 128, 128, 0, 128, 128, 128 );
    g.addColorStop( 0, 'rgba(0,0,0,0.38)' );
    g.addColorStop( 0.5, 'rgba(0,0,0,0.16)' );
    g.addColorStop( 1, 'rgba(0,0,0,0)' );
    ctx.fillStyle = g;
    ctx.fillRect( 0, 0, 256, 256 );

    const tex = new THREE.CanvasTexture( c );
    const mat = new THREE.MeshBasicMaterial( { map: tex, transparent: true, depthWrite: false } );
    const side = Math.max( size.x, size.z ) * 1.9;
    const plane = new THREE.Mesh( new THREE.PlaneGeometry( side, side ), mat );
    plane.rotation.x = - Math.PI / 2;
    plane.position.y = - size.y / 2 - maxDimEpsilon();
    plane.renderOrder = - 1;
    scene.add( plane );
  }

  function maxDimEpsilon() { return modelMaxDim * 0.002; }

  // Each brick is the group that directly holds a mesh + its outline edges.
  // Collect those groups once, caching per brick: rest position, world-up
  // direction and radial offset from the model centre, all expressed in the
  // brick's parent-local frame so nested/rotated submodels behave correctly.
  function ensureBrickData() {
    if ( brickGroups ) return brickGroups;
    const seen = new Set();
    const arr = [];
    let order = 0;
    const worldUp = new THREE.Vector3( 0, 1, 0 );
    model.updateWorldMatrix( true, true );
    model.traverse( c => {
      if ( ! ( c.isMesh || c.isLineSegments || c.isLine ) ) return;
      const g = c.parent;
      if ( ! g || seen.has( g ) ) return;
      seen.add( g );
      const invParent = g.parent.getWorldQuaternion( new THREE.Quaternion() ).invert();
      g.userData.restPos = g.position.clone();
      g.userData.upLocal = worldUp.clone().applyQuaternion( invParent ).normalize();
      // Model is centred at the origin, so the brick's world position IS its
      // offset from centre; express that as a parent-local vector for explode.
      g.userData.offsetLocal = g.getWorldPosition( new THREE.Vector3() ).applyQuaternion( invParent );
      g.userData.step = buildingStepOf( g );
      g.userData.order = order ++;
      g.userData.effColor = effColorCode( g );
      arr.push( g );
    } );
    brickGroups = arr;
    return arr;
  }

  // The colour a brick actually renders in. A part placed with colour 16
  // ("inherit") takes its colour from the submodel that holds it.
  function effColorCode( g ) {
    for ( let a = g; a && a !== scene; a = a.parent ) {
      const code = a.userData && a.userData.colorCode !== undefined ? String( a.userData.colorCode ) : null;
      if ( code !== null && code !== '16' && code !== '24' ) return code;
    }
    return undefined;
  }

  function bricksInBuildOrder() {
    return ensureBrickData().slice().sort(
      ( a, b ) => ( a.userData.step - b.userData.step ) || ( a.userData.order - b.userData.order )
    );
  }

  // ------------------------------------------------------------ state guards

  // Puts the model back into the plain assembled state before another feature
  // takes over: no build animation, no explode, no step filter, no ghost.
  function normalizeState() {
    collapseGhost( null ); // instant teardown (also cancels a twin still loading)
    if ( buildAnim ) finishBuild();
    if ( stepMode ) exitStepMode();
    clearAllHighlights();
    if ( exploded || explodeFactor > 0.001 ) {
      exploded = false;
      explodeTarget = 0;
      if ( explodeBtn ) explodeBtn.textContent = '⤢ Explode';
    }
    restartAt = null;
  }

  // ------------------------------------------------------ build animation

  // Builds the animation timeline (brick order + timing) without starting the
  // clock. Lazily created so the scrubber can seek into a build even before the
  // user presses play. Returns null for models too small to animate.
  function ensureBuildTimeline() {
    if ( buildAnim ) return buildAnim;
    const bricks = bricksInBuildOrder();
    if ( bricks.length <= 1 ) return null;
    // ms between bricks; the floor stretches very large models (the 1024) so
    // its build runs ~50% longer instead of bottoming out too fast.
    const stagger = THREE.MathUtils.clamp( 4200 / bricks.length, 12, 110 );
    const fallDur = 800; // ms per brick to drop into place
    // Reduced-motion users get an instant in-order reveal with no drop.
    const dropHeight = ( BUILD_STYLE === 'fall' && ! reduceMotion ) ? modelMaxDim * 2.0 : 0;
    const totalDur = ( bricks.length - 1 ) * stagger + fallDur;
    buildAnim = { bricks, stagger, fallDur, dropHeight, totalDur, startTime: performance.now(), scrubbing: false, paused: false, progress: 0 };
    container.classList.add( 'is-building' );
    controls.autoRotate = false;
    return buildAnim;
  }

  // Plays the build animation once, then returns to the finished + auto-spin state.
  // Safe to call repeatedly (e.g. from the Start button); restarts from the top.
  function playBuild() {
    if ( ! model ) return;
    collapseGhost( null );
    if ( stepMode ) exitStepMode();
    finishBuild(); // reset any in-flight build / explode before restarting
    const a = ensureBuildTimeline();
    if ( ! a ) return;
    a.startTime = performance.now();
    a.scrubbing = false;
    a.paused = false;
    a.progress = 0;
    restartAt = null;
    updatePlayBtn();
  }

  // Play/pause toggle: starts a build if none is running, otherwise pauses or
  // resumes the current one. In 'steps' mode it plays through the building
  // steps instead, one instruction step at a time.
  function togglePlay() {
    if ( ! model ) return;
    if ( playMode === 'steps' ) {
      if ( stepPlayer ) { stepPlayer = null; updatePlayBtn(); return; }
      if ( ! stepMode ) enterStepMode( 0 );
      else if ( curStep >= numSteps - 1 ) setStep( 0 ); // replay from the top
      stepPlayer = { nextAt: performance.now() + STEP_PLAY_MS };
      updatePlayBtn();
      return;
    }
    if ( ! buildAnim || stepMode ) {
      const fromBrick = stepMode ? curBrick : null; // ▶ after brick-stepping resumes the film there
      playBuild();
      if ( fromBrick !== null && buildAnim ) buildAnim.startTime = performance.now() - fromBrick * buildAnim.stagger;
      return;
    }
    if ( buildAnim.paused ) {
      buildAnim.paused = false;
      buildAnim.startTime = performance.now() - buildAnim.progress * buildAnim.totalDur;
    } else {
      buildAnim.paused = true;
    }
    updatePlayBtn();
  }

  function updatePlayBtn() {
    if ( ! playBtn ) return;
    const playing = ( buildAnim && ! buildAnim.paused && ! buildAnim.scrubbing ) || !! stepPlayer;
    playBtn.textContent = playing ? '⏸' : '▶';
    playBtn.setAttribute( 'aria-label', playing ? 'Pause' : 'Play build animation' );
  }

  // Switches what ▶ and the progress bar operate on: the falling-bricks film
  // ('bricks') or the numbered instruction steps ('steps'). Steps mode makes
  // the scrubber jump straight to any step — no endless ‹ › clicking on the
  // 1024-brick model.
  function setPlayMode( m ) {
    if ( playMode === m || ! model ) return;
    playMode = m;
    if ( modeBtns ) {
      modeBtns.bricks.classList.toggle( 'is-active', m === 'bricks' );
      modeBtns.steps.classList.toggle( 'is-active', m === 'steps' );
    }
    if ( stepBtns ) {
      const unit = m === 'steps' ? 'building step' : 'brick';
      stepBtns.prev.title = `Previous ${unit}`;
      stepBtns.prev.setAttribute( 'aria-label', `Previous ${unit}` );
      stepBtns.next.title = `Next ${unit}`;
      stepBtns.next.setAttribute( 'aria-label', `Next ${unit}` );
    }
    stepPlayer = null;
    restartAt = null;
    if ( m === 'steps' ) {
      if ( buildAnim ) finishBuild();
      if ( ! stepMode ) enterStepMode( 0 );
      else if ( curBrick !== null ) setStep( curStep ); // same place, coarser grain
    } else {
      if ( stepMode ) exitStepMode();
      if ( scrubber ) scrubber.value = 0;
    }
    updatePlayBtn();
  }

  // Advances the step player; called once per rendered frame.
  function stepStepPlayer() {
    if ( ! stepPlayer || ! stepMode ) return;
    if ( performance.now() < stepPlayer.nextAt ) return;
    if ( curStep >= numSteps - 1 ) { stepPlayer = null; updatePlayBtn(); return; }
    setStep( curStep + 1 );
    stepPlayer.nextAt = performance.now() + STEP_PLAY_MS;
  }

  // Positions/reveals every brick for a given point on the timeline (ms).
  function applyBuildAt( elapsed ) {
    const { bricks, stagger, fallDur, dropHeight } = buildAnim;
    let landed = 0;
    for ( let i = 0; i < bricks.length; i ++ ) {
      const e = elapsed - i * stagger;
      const g = bricks[ i ];
      if ( e < 0 ) { g.visible = false; continue; }
      landed ++;
      g.visible = true;
      if ( dropHeight > 0 ) {
        const t = Math.min( 1, e / fallDur );
        const h = dropHeight * ( 1 - t * t ); // ease-in: accelerate like gravity
        g.position.copy( g.userData.restPos ).addScaledVector( g.userData.upLocal, h );
      }
    }
    setStatus( `🧱 ${landed} / ${bricks.length}` );
  }

  // Advances (or holds, while paused/scrubbing) the build animation; per frame.
  function stepBuildAnim() {
    if ( ! buildAnim ) return;
    const a = buildAnim;
    const held = a.scrubbing || a.paused;
    let elapsed;
    if ( held ) {
      elapsed = a.progress * a.totalDur;
    } else {
      elapsed = performance.now() - a.startTime;
      a.progress = Math.min( 1, elapsed / a.totalDur );
    }
    applyBuildAt( Math.min( elapsed, a.totalDur ) );
    if ( scrubber && ! a.scrubbing ) scrubber.value = Math.min( 1, elapsed / a.totalDur ) * 1000;
    if ( ! held && elapsed >= a.totalDur ) {
      finishBuild();
      if ( ! reduceMotion ) restartAt = performance.now() + LOOP_DELAY; // endless loop
    }
  }

  // User grabbed the scrubber: hold the build at the dragged position. In
  // steps mode the bar is quantised to instruction steps and seeks directly.
  function onScrubInput() {
    if ( playMode === 'steps' ) {
      stepPlayer = null;
      const k = Math.round( scrubber.value / 1000 * ( numSteps - 1 ) );
      if ( ! stepMode ) enterStepMode( k );
      else if ( k !== curStep ) setStep( k );
      updatePlayBtn();
      return;
    }
    if ( stepMode ) exitStepMode();
    collapseGhost( null );
    const a = ensureBuildTimeline();
    if ( ! a ) return;
    a.scrubbing = true;
    a.progress = scrubber.value / 1000;
    restartAt = null; // user took control; stop the auto-loop
    updatePlayBtn();
  }

  // User released the scrubber: resume from here, preserving the paused state.
  function onScrubRelease() {
    if ( playMode === 'steps' ) return; // steps mode seeks live; stay put
    const a = buildAnim;
    if ( ! a ) return;
    const p = scrubber.value / 1000;
    a.progress = p;
    a.scrubbing = false;
    if ( p >= 1 && ! a.paused ) { finishBuild(); return; }
    if ( ! a.paused ) a.startTime = performance.now() - p * a.totalDur;
    updatePlayBtn();
  }

  function finishBuild() {
    buildAnim = null;
    explodeTarget = explodeFactor = 0;
    exploded = false;
    if ( explodeBtn ) explodeBtn.textContent = '⤢ Explode';
    if ( scrubber ) scrubber.value = 0;
    updatePlayBtn();
    if ( ! stepMode ) setStatus( '' );
    if ( model ) model.traverse( c => {
      if ( c.isMesh || c.isLineSegments || c.isLine ) c.visible = true;
      else if ( c.isGroup ) {
        c.visible = true;
        if ( c.userData.restPos ) c.position.copy( c.userData.restPos );
      }
    } );
    container.classList.remove( 'is-building' );
    if ( stepMode ) applyStep(); // step filter survives a finishBuild reset
    controls.autoRotate = ! reduceMotion && ! stepMode;
  }

  // First time the viewer is both loaded and on screen, play the build once —
  // unless the user beat the autoplay to it (stepping, touring, ghosting or
  // scrubbing before the IntersectionObserver fires must not be stomped).
  // The superposition viewer enters its superposed state instead — also for
  // reduced-motion users, since a static superposition is a state, not motion.
  function maybeAutoPlay() {
    if ( hasAutoPlayed || ! model || ! visible ) return;
    if ( isPsiViewer && TWIN[ slug ] ) {
      hasAutoPlayed = true;
      if ( ! ghost && ! stepMode && ! buildAnim ) toggleSuperposition();
      return;
    }
    if ( reduceMotion ) return;
    hasAutoPlayed = true;
    if ( stepMode || ghost || buildAnim || ( tour && tour.open ) ) return;
    playBuild();
  }

  // ------------------------------------------------------------- explode

  function toggleExplode() {
    if ( ! model ) return;
    restartAt = null; // exploring pauses the auto-loop
    collapseGhost( null );
    if ( stepMode ) exitStepMode();
    if ( buildAnim ) finishBuild(); // can't explode mid-build
    ensureBrickData();
    exploded = ! exploded;
    explodeTarget = exploded ? 1 : 0;
    controls.autoRotate = ! reduceMotion;
    if ( explodeBtn ) explodeBtn.textContent = exploded ? '⤡ Collapse' : '⤢ Explode';
  }

  // Eases the radial spread toward its target; called once per rendered frame.
  function stepExplode() {
    if ( ! model || ! brickGroups || buildAnim ) return;
    const settled = Math.abs( explodeFactor - explodeTarget ) < 0.001;
    if ( settled && explodeFactor === 0 ) return; // assembled and idle
    explodeFactor = settled ? explodeTarget : explodeFactor + ( explodeTarget - explodeFactor ) * 0.15;
    const k = 0.6 * explodeFactor;
    for ( const g of brickGroups ) g.position.copy( g.userData.restPos ).addScaledVector( g.userData.offsetLocal, k );
  }

  // ------------------------------------------------- step-through instructions

  function setStatus( text ) {
    if ( ! statusLabel ) return;
    statusLabel.textContent = text;
    statusLabel.style.display = text ? '' : 'none';
  }

  // Caption for a step: Studio's own step description when the file has them
  // (System One), otherwise the name of the submodel most of the step's bricks
  // belong to (Wall, Cryostat, Rack, ... in the other two models).
  function stepCaption( n ) {
    const fromFile = meta && meta.captions && meta.captions[ n ];
    if ( fromFile ) return fromFile;
    if ( ! stepNames ) {
      stepNames = [];
      const tally = [];
      for ( const g of ensureBrickData() ) {
        const s = g.userData.step;
        let name = '';
        for ( let a = g.parent; a && a !== model.parent; a = a.parent ) {
          if ( a === model ) break;
          // Studio names duplicated or mirrored submodels "wing copy 2", "wing_mirrored".
          if ( a.name && ! /\.dat$/i.test( a.name ) ) { name = a.name.replace( /( copy( \d+)?)?(_mirrored)?$/i, '' ); break; }
        }
        if ( ! name ) continue;
        ( tally[ s ] = tally[ s ] || {} )[ name ] = ( ( tally[ s ] || {} )[ name ] || 0 ) + 1;
      }
      tally.forEach( ( t, s ) => {
        stepNames[ s ] = titleCase( Object.entries( t ).sort( ( a, b ) => b[ 1 ] - a[ 1 ] )[ 0 ][ 0 ] );
      } );
    }
    return stepNames[ n ] || '';
  }

  // Shared setup for both stepping granularities (building steps and single bricks).
  function enterStepShell() {
    collapseGhost( null );
    if ( buildAnim ) finishBuild();
    restartAt = null; // a pending build-loop restart must not stomp step mode
    exploded = false;
    explodeTarget = 0;
    if ( explodeBtn ) explodeBtn.textContent = '⤢ Explode';
    closeTour();
    ensureBrickData();
    stepMode = true;
    controls.autoRotate = false;
  }

  function enterStepMode( n ) {
    if ( ! model ) return;
    enterStepShell();
    setStep( THREE.MathUtils.clamp( n, 0, numSteps - 1 ) );
  }

  function enterBrickMode( k ) {
    if ( ! model ) return;
    enterStepShell();
    setBrick( THREE.MathUtils.clamp( k, 0, ensureBrickData().length - 1 ) );
  }

  function exitStepMode() {
    if ( ! stepMode ) return;
    stepMode = false;
    curBrick = null;
    stepPlayer = null;
    updatePlayBtn();
    clearStepFlash();
    if ( stepParts ) stepParts.style.display = 'none';
    setStatus( '' );
    if ( model ) for ( const g of ensureBrickData() ) g.visible = true;
    controls.autoRotate = ! reduceMotion;
  }

  function setStep( n ) {
    curStep = n;
    curBrick = null;
    applyStep();
    const cap = stepCaption( n );
    setStatus( `Step ${n + 1} / ${numSteps}${cap ? ' · ' + cap : ''}` );
    if ( playMode === 'steps' && scrubber ) {
      scrubber.value = numSteps > 1 ? Math.round( n / ( numSteps - 1 ) * 1000 ) : 0;
    }
    clearStepFlash(); // stepping fast must not strand the previous highlight
    const fresh = ensureBrickData().filter( g => g.userData.step === n );
    // Like printed instructions, the bricks added in this step stay softly
    // tinted for the whole step, and a callout lists what to pick up.
    if ( fresh.length ) stepFlash = { restore: swapHighlight( fresh, 0x1a7fd4, 0.45 ) };
    updateStepParts( fresh );
  }

  // Brick-granularity sibling of setStep: the first k+1 bricks of the build
  // order are placed, the newest one is tinted and called out.
  function setBrick( k ) {
    const bricks = bricksInBuildOrder();
    curBrick = k;
    curStep = bricks[ k ].userData.step; // captions and share links stay step-aware
    applyStep();
    const cap = stepCaption( curStep );
    setStatus( `🧱 ${k + 1} / ${bricks.length}${cap ? ' · ' + cap : ''}` );
    if ( scrubber ) scrubber.value = bricks.length > 1 ? Math.round( k / ( bricks.length - 1 ) * 1000 ) : 0;
    clearStepFlash();
    stepFlash = { restore: swapHighlight( [ bricks[ k ] ], 0x1a7fd4, 0.45 ) };
    updateStepParts( [ bricks[ k ] ] );
  }

  // Restores the current step's highlight before dropping it.
  function clearStepFlash() {
    if ( stepFlash ) stepFlash.restore();
    stepFlash = null;
  }

  function applyStep() {
    if ( curBrick !== null ) {
      const bricks = bricksInBuildOrder();
      for ( let i = 0; i < bricks.length; i ++ ) bricks[ i ].visible = i <= curBrick;
      return;
    }
    for ( const g of ensureBrickData() ) g.visible = g.userData.step <= curStep;
  }

  // The per-step parts callout: which bricks (part + colour + count) the
  // current step adds — the interactive version of the parts box printed
  // next to each step in the PDF instructions.
  function updateStepParts( fresh ) {
    if ( ! stepParts ) {
      stepParts = document.createElement( 'div' );
      stepParts.className = 'viewer-stepparts';
      container.appendChild( stepParts );
    }
    stepParts.innerHTML = '';
    stepParts.style.display = '';
    const head = document.createElement( 'div' );
    head.className = 'viewer-stepparts-head';
    head.textContent = fresh.length === 1 ? 'Add this brick' : 'Add these bricks';
    stepParts.appendChild( head );

    const lots = new Map();
    for ( const g of fresh ) {
      const file = ( g.name || '' ).split( '/' ).pop().toLowerCase();
      if ( ! /\.dat$/.test( file ) ) continue;
      const code = g.userData.effColor !== undefined ? g.userData.effColor : '?';
      const key = file + '|' + code;
      if ( ! lots.has( key ) ) lots.set( key, { file, code, count: 0, bricks: [] } );
      const lot = lots.get( key );
      lot.count ++;
      lot.bricks.push( g );
    }
    for ( const lot of [ ...lots.values() ].sort( ( a, b ) => b.count - a.count ) ) {
      const num = lot.file.replace( /\.dat$/, '' );
      const desc = ( meta && meta.parts[ lot.file ] ) || num;
      const col = ( meta && meta.colors[ lot.code ] ) || {};
      const row = document.createElement( 'button' );
      row.type = 'button';
      row.className = 'viewer-stepparts-row';
      row.title = `${desc} (${num})${col.name ? ' — ' + col.name : ''}. Click to flash these bricks in the model.`;
      const sw = document.createElement( 'span' );
      sw.className = 'viewer-chip-swatch';
      sw.style.background = col.hex || '#ccc';
      const count = document.createElement( 'span' );
      count.className = 'viewer-stepparts-count';
      count.textContent = lot.count + '×';
      const label = document.createElement( 'span' );
      label.className = 'viewer-parts-name';
      label.textContent = desc;
      row.append( sw, count, label );
      row.addEventListener( 'click', () => {
        if ( flashRestore ) flashRestore();
        const restore = swapHighlight( lot.bricks, 0xffb100, 0.9 );
        flashRestore = restore;
        setTimeout( () => { if ( flashRestore === restore ) { restore(); flashRestore = null; } }, 1200 );
      } );
      stepParts.appendChild( row );
    }
  }

  function stepPrev() {
    if ( ! model ) return;
    stepPlayer = null; // manual stepping pauses the step player
    updatePlayBtn();
    if ( playMode === 'bricks' ) { nudgeBrick( - 1 ); return; }
    if ( ! stepMode ) { enterStepMode( numSteps - 1 ); return; }
    if ( curStep <= 0 ) { exitStepMode(); return; }
    setStep( curStep - 1 );
  }

  function stepNext() {
    if ( ! model ) return;
    stepPlayer = null; // manual stepping pauses the step player
    updatePlayBtn();
    if ( playMode === 'bricks' ) { nudgeBrick( 1 ); return; }
    if ( ! stepMode ) { enterStepMode( 0 ); return; }
    if ( curStep >= numSteps - 1 ) { exitStepMode(); return; }
    setStep( curStep + 1 );
  }

  // ‹ › in Bricks mode: place or remove one brick at a time, in build order.
  function nudgeBrick( d ) {
    const total = ensureBrickData().length;
    if ( ! total ) return;
    if ( ! stepMode || curBrick === null ) {
      // Entering: pick up from the film position when one is running, from the
      // current building step when one is shown (a shared link), otherwise
      // from whichever end matches the direction.
      let k = d > 0 ? 0 : total - 1;
      if ( buildAnim ) {
        const a = buildAnim;
        const elapsed = ( a.scrubbing || a.paused ) ? a.progress * a.totalDur : performance.now() - a.startTime;
        const landed = THREE.MathUtils.clamp( Math.floor( elapsed / a.stagger ) + 1, 0, total );
        k = THREE.MathUtils.clamp( landed - 1 + d, 0, total - 1 );
      } else if ( stepMode ) {
        const bricks = bricksInBuildOrder();
        let last = 0;
        for ( let i = 0; i < total; i ++ ) if ( bricks[ i ].userData.step <= curStep ) last = i;
        k = THREE.MathUtils.clamp( last + d, 0, total - 1 );
      }
      enterBrickMode( k );
      return;
    }
    const k = curBrick + d;
    if ( k < 0 || k >= total ) { exitStepMode(); return; }
    setBrick( k );
  }

  // ------------------------------------------------- part identification

  // Core temporary-material swapper behind highlights and dims; returns a
  // function that restores the originals. Effects overlap (step flash + click
  // flash + parts selection + chandelier reveal can hit the same brick), so
  // they are refcounted per object: the true original material is captured
  // once, and only the last restore puts it back — a late restore can never
  // resurrect a temporary material as the "original".
  function swapMaterials( bricks, mapMat, includeLines = false ) {
    const objs = [];
    for ( const g of bricks ) {
      for ( const c of g.children ) {
        const isEdge = ( c.isLineSegments || c.isLine ) && c.material && c.material.isLineBasicMaterial;
        if ( ! c.isMesh && ! ( includeLines && isEdge ) ) continue;
        let entry = hlActive.get( c );
        if ( ! entry ) {
          entry = { count: 0, orig: c.material };
          hlActive.set( c, entry );
          c.material = Array.isArray( entry.orig ) ? entry.orig.map( mapMat ) : mapMat( entry.orig );
        }
        entry.count ++;
        objs.push( c );
      }
    }
    let restored = false;
    return () => {
      if ( restored ) return;
      restored = true;
      for ( const c of objs ) {
        const entry = hlActive.get( c );
        if ( entry && -- entry.count <= 0 ) {
          c.material = entry.orig;
          hlActive.delete( c );
        }
      }
    };
  }

  // Emissive-tinted highlight; clones are cached per source material + colour.
  function swapHighlight( bricks, color = 0x1a7fd4, intensity = 0.65 ) {
    const hl = m => {
      if ( ! m || ! m.isMaterial || ! ( 'emissive' in m ) ) return m;
      let byColor = highlightMats.get( m );
      if ( ! byColor ) { byColor = new Map(); highlightMats.set( m, byColor ); }
      if ( ! byColor.has( color ) ) {
        const c = m.clone();
        c.emissive = new THREE.Color( color );
        c.emissiveIntensity = intensity;
        byColor.set( color, c );
      }
      return byColor.get( color );
    };
    return swapMaterials( bricks, hl );
  }

  // Fades bricks (surfaces and outline edges) to near-transparent — used to
  // look through the model at the chandelier during a circuit run and at the
  // tour's interior stops.
  const dimMats = new Map(); // material -> faded clone
  function swapDim( bricks ) {
    const dim = m => {
      if ( ! m || ! m.isMaterial ) return m;
      if ( ! dimMats.has( m ) ) {
        const c = m.clone();
        // Edges almost vanish: on the 1024-brick model, a thousand faint
        // outlines would otherwise still add up to a grey haze.
        c.transparent = true;
        c.opacity = m.isLineBasicMaterial ? 0.03 : 0.09;
        c.depthWrite = false;
        dimMats.set( m, c );
      }
      return dimMats.get( m );
    };
    const restoreMats = swapMaterials( bricks, dim, true );
    // Conditional edge lines use a shader material that ignores the swap;
    // thousands of them read as dark noise, so they hide outright.
    const hidden = [];
    for ( const g of bricks ) {
      for ( const c of g.children ) {
        if ( ( c.isLineSegments || c.isLine ) && c.visible &&
             ! ( c.material && c.material.isLineBasicMaterial ) ) {
          c.visible = false;
          hidden.push( c );
        }
      }
    }
    return () => {
      restoreMats();
      for ( const c of hidden ) c.visible = true;
    };
  }

  // Undoes every live highlight (step flash, click flash, parts selection) so
  // features that capture materials directly — the superposition ghost — never
  // see a highlight clone as the brick's real material.
  function clearAllHighlights() {
    clearStepFlash();
    if ( flashRestore ) { flashRestore(); flashRestore = null; }
    clearPartsSelection();
  }

  // The brick a rendered object belongs to: nearest ancestor named like an
  // LDraw part file ("parts/3001.dat"); falls back to the mesh's parent group.
  function brickOf( obj ) {
    for ( let n = obj; n && n !== model; n = n.parent ) {
      if ( n.isGroup && /\.dat$/i.test( n.name || '' ) ) return n;
    }
    return obj.parent;
  }

  function identifyAt( ev ) {
    if ( ! model ) return;
    const r = container.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ( ( ev.clientX - r.left ) / r.width ) * 2 - 1,
      - ( ( ev.clientY - r.top ) / r.height ) * 2 + 1
    );
    const ray = new THREE.Raycaster();
    ray.setFromCamera( ndc, camera );
    // A brick hidden by step mode has visible=false on its group, not its mesh,
    // so effective visibility means checking the whole ancestor chain.
    const shown = o => { for ( let n = o; n; n = n.parent ) if ( ! n.visible ) return false; return true; };
    const hit = ray.intersectObject( model, true ).find( i => i.object.isMesh && shown( i.object ) );
    if ( ! hit ) {
      hideChip();
      // A click on the empty background pauses or resumes the idle spin.
      if ( ! buildAnim && ! stepMode && ! ( tour && tour.open ) ) {
        controls.autoRotate = ! controls.autoRotate;
        toast( controls.autoRotate ? 'Rotation resumed.' : 'Rotation paused — click the background to restart it.' );
      }
      return;
    }

    const brick = brickOf( hit.object );
    if ( ! brick ) return;

    // Flash the brick.
    if ( flashRestore ) flashRestore();
    const restore = swapHighlight( [ brick ] );
    flashRestore = restore;
    setTimeout( () => { if ( flashRestore === restore ) { restore(); flashRestore = null; } }, 1200 );

    // Identify it.
    const file = ( brick.name || '' ).split( '/' ).pop().toLowerCase();
    const num = file.replace( /\.dat$/, '' );
    const desc = ( meta && meta.parts[ file ] ) || 'LEGO part';
    let code = effColorCode( brick );
    let colName = ( meta && meta.colors[ code ] && meta.colors[ code ].name ) || '';
    let colHex = ( meta && meta.colors[ code ] && meta.colors[ code ].hex ) || '';
    if ( ! colHex ) {
      const m = Array.isArray( hit.object.material ) ? hit.object.material[ 0 ] : hit.object.material;
      if ( m && m.color ) colHex = '#' + m.color.getHexString();
      if ( m && ! colName ) colName = m.name || '';
    }
    showChip( { num, desc, colName, colHex } );
  }

  function showChip( { num, desc, colName, colHex } ) {
    if ( ! chip ) {
      chip = document.createElement( 'div' );
      chip.className = 'viewer-chip';
      container.appendChild( chip );
    }
    chip.innerHTML = '';
    const sw = document.createElement( 'span' );
    sw.className = 'viewer-chip-swatch';
    sw.style.background = colHex || '#ccc';
    const txt = document.createElement( 'span' );
    txt.textContent = `${desc} · ${num}${colName ? ' · ' + colName : ''}`;
    const link = document.createElement( 'a' );
    link.href = `https://www.bricklink.com/v2/catalog/catalogitem.page?P=${encodeURIComponent( num )}`;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'BrickLink ↗';
    chip.append( sw, txt, link );
    chip.classList.add( 'is-open' );
    clearTimeout( chipTimer );
    chipTimer = setTimeout( hideChip, 5000 );
  }

  function hideChip() {
    if ( chip ) chip.classList.remove( 'is-open' );
    clearTimeout( chipTimer );
  }

  // ---------------------------------------------------------- parts panel

  function togglePartsPanel() {
    if ( partsPanel ) {
      clearPartsSelection();
      document.removeEventListener( 'fullscreenchange', placePartsPanel );
      partsPanel.remove();
      partsPanel = null;
      return;
    }
    if ( ! model ) return;
    const bricks = ensureBrickData();

    // Group bricks into lots: same part file + same colour.
    const lots = new Map();
    for ( const g of bricks ) {
      const file = ( g.name || '' ).split( '/' ).pop().toLowerCase();
      if ( ! /\.dat$/.test( file ) ) continue;
      const code = g.userData.effColor !== undefined ? g.userData.effColor : '?';
      const key = file + '|' + code;
      if ( ! lots.has( key ) ) lots.set( key, { file, code, count: 0, bricks: [] } );
      const lot = lots.get( key );
      lot.count ++;
      lot.bricks.push( g );
    }
    const sorted = [ ...lots.values() ].sort( ( a, b ) => b.count - a.count );

    partsPanel = document.createElement( 'div' );
    partsPanel.className = 'viewer-parts';
    const head = document.createElement( 'div' );
    head.className = 'viewer-parts-head';
    head.textContent = `${bricks.length} bricks · ${sorted.length} lots`;
    const close = document.createElement( 'button' );
    close.type = 'button';
    close.className = 'viewer-parts-close';
    close.textContent = '✕';
    close.setAttribute( 'aria-label', 'Close parts list' );
    close.addEventListener( 'click', togglePartsPanel );
    head.appendChild( close );
    partsPanel.appendChild( head );

    const list = document.createElement( 'div' );
    list.className = 'viewer-parts-list';
    for ( const lot of sorted ) {
      const num = lot.file.replace( /\.dat$/, '' );
      const desc = ( meta && meta.parts[ lot.file ] ) || num;
      const col = ( meta && meta.colors[ lot.code ] ) || {};
      const row = document.createElement( 'button' );
      row.type = 'button';
      row.className = 'viewer-parts-row';
      row.title = `${desc} (${num})${col.name ? ' — ' + col.name : ''}. Click to highlight in the model.`;
      const sw = document.createElement( 'span' );
      sw.className = 'viewer-chip-swatch';
      sw.style.background = col.hex || '#ccc';
      const label = document.createElement( 'span' );
      label.className = 'viewer-parts-name';
      label.textContent = desc;
      const count = document.createElement( 'span' );
      count.className = 'viewer-parts-count';
      count.textContent = '×' + lot.count;
      row.append( sw, label, count );
      row.addEventListener( 'click', () => selectLot( lot, row ) );
      list.appendChild( row );
    }
    partsPanel.appendChild( list );
    placePartsPanel();
    document.addEventListener( 'fullscreenchange', placePartsPanel );
  }

  // Like the tour card, the parts list lives below the viewer in the page
  // flow so it never covers the model; fullscreen has no "below", so there
  // it floats over the right edge instead.
  function placePartsPanel() {
    if ( ! partsPanel ) return;
    if ( document.fullscreenElement === container ) {
      if ( partsPanel.parentElement !== container ) container.appendChild( partsPanel );
      partsPanel.classList.add( 'is-overlay' );
    } else {
      if ( partsPanel.previousElementSibling !== container ) container.insertAdjacentElement( 'afterend', partsPanel );
      partsPanel.classList.remove( 'is-overlay' );
    }
  }

  function clearPartsSelection() {
    if ( ! partsSelected ) return;
    partsSelected.restore();
    partsSelected.row.classList.remove( 'is-active' );
    partsSelected = null;
  }

  function selectLot( lot, row ) {
    const wasActive = partsSelected && partsSelected.key === lot.file + '|' + lot.code;
    clearPartsSelection();
    if ( wasActive ) return;
    partsSelected = { key: lot.file + '|' + lot.code, restore: swapHighlight( lot.bricks ), row };
    row.classList.add( 'is-active' );
  }

  // -------------------------------------------------------------- anatomy tour

  // Bricks a tour stop refers to: matched by submodel name and/or colour
  // code, both checked along the whole ancestor chain (alias parts carry
  // their colour on an outer group; submodel membership is always an
  // ancestor). Returns null when the spec has no geometry filters.
  function matchSpotBricks( spec ) {
    if ( ! spec.group && ! spec.color ) return null;
    let bricks = ensureBrickData();
    if ( spec.group ) {
      bricks = bricks.filter( g => {
        for ( let a = g; a && a !== scene; a = a.parent ) {
          if ( a.isGroup && a.name && ! /\.dat$/i.test( a.name ) &&
               a.name.toLowerCase().includes( spec.group ) ) return true;
        }
        return false;
      } );
    }
    if ( spec.color ) {
      bricks = bricks.filter( g => {
        for ( let a = g; a && a !== scene; a = a.parent ) {
          if ( a.userData && spec.color.includes( String( a.userData.colorCode ) ) ) return true;
        }
        return false;
      } );
    }
    return bricks;
  }

  function resolveAnchor( spec ) {
    const world = new THREE.Vector3();
    model.updateWorldMatrix( true, true );

    let bricks = matchSpotBricks( spec );

    if ( bricks && bricks.length ) {
      // Optionally narrow to one region so the dot sits on the component's
      // visible face instead of a centroid floating between parts.
      const yOf = g => g.getWorldPosition( new THREE.Vector3() ).y;
      if ( spec.pick === 'side' ) {
        bricks = [ bricks.reduce( ( a, b ) =>
          Math.abs( b.getWorldPosition( world ).x ) > Math.abs( a.getWorldPosition( new THREE.Vector3() ).x ) ? b : a ) ];
      } else if ( spec.pick === 'top' || spec.pick === 'bottom' ) {
        bricks = [ bricks.reduce( ( a, b ) =>
          ( spec.pick === 'top' ? yOf( b ) > yOf( a ) : yOf( b ) < yOf( a ) ) ? b : a ) ];
      } else if ( spec.pick === 'mid' ) {
        const ys = bricks.map( yOf );
        const lo = Math.min( ...ys ), hi = Math.max( ...ys );
        const mid = bricks.filter( ( g, i ) => ys[ i ] > lo + ( hi - lo ) * 0.25 && ys[ i ] < lo + ( hi - lo ) * 0.75 );
        if ( mid.length ) bricks = mid;
      }
      const box = new THREE.Box3();
      const all = new THREE.Box3();
      for ( const g of bricks ) all.union( box.setFromObject( g ) );
      return model.worldToLocal( all.getCenter( world ) );
    }

    // Fallback: normalised bounding-box coordinates on the assembled model.
    const mb = new THREE.Box3().setFromObject( model );
    const size = mb.getSize( new THREE.Vector3() );
    world.set(
      mb.min.x + spec.at[ 0 ] * size.x,
      mb.min.y + spec.at[ 1 ] * size.y,
      mb.min.z + spec.at[ 2 ] * size.z
    );
    return model.worldToLocal( world );
  }

  function toggleTour() {
    if ( tour && tour.open ) { closeTour(); return; }
    if ( ! model || ! ANATOMY[ slug ] ) return;
    normalizeState();
    if ( ! tour ) {
      const spots = ANATOMY[ slug ].map( spec => ( {
        ...spec,
        local: resolveAnchor( spec ),
        bricks: spec.reveal ? matchSpotBricks( spec ) : null,
      } ) );
      const dotsEl = document.createElement( 'div' );
      dotsEl.className = 'viewer-hotspots';
      spots.forEach( ( s, i ) => {
        const d = document.createElement( 'button' );
        d.type = 'button';
        d.className = 'viewer-hotspot';
        d.textContent = String( i + 1 );
        d.setAttribute( 'aria-label', s.title );
        d.addEventListener( 'click', () => openSpot( i ) );
        dotsEl.appendChild( d );
        s.dot = d;
      } );
      const card = document.createElement( 'div' );
      card.className = 'viewer-tourcard';
      container.appendChild( dotsEl );
      // The card lives below the viewer, outside the frame, so it never covers
      // the model. Fullscreen has no "below", so it reparents as an overlay.
      container.insertAdjacentElement( 'afterend', card );
      document.addEventListener( 'fullscreenchange', placeTourCard );
      tour = { spots, dotsEl, card, open: false, idx: - 1, revealRestore: null };
    }
    tour.open = true;
    tour.dotsEl.style.display = '';
    placeTourCard();
    controls.autoRotate = false;
    openSpot( 0 );
  }

  // In normal flow the card sits after the viewer element; while the viewer is
  // fullscreen only its own subtree is visible, so the card moves inside and
  // floats over the bottom edge instead.
  function placeTourCard() {
    if ( ! tour ) return;
    const fs = document.fullscreenElement === container;
    if ( fs && tour.card.parentElement !== container ) {
      container.appendChild( tour.card );
      tour.card.classList.add( 'is-overlay' );
    } else if ( ! fs && tour.card.parentElement === container ) {
      container.insertAdjacentElement( 'afterend', tour.card );
      tour.card.classList.remove( 'is-overlay' );
    }
  }

  function closeTour() {
    if ( ! tour || ! tour.open ) return;
    tour.open = false;
    tour.idx = - 1;
    if ( tour.revealRestore ) { tour.revealRestore(); tour.revealRestore = null; }
    tour.dotsEl.style.display = 'none';
    tour.card.classList.remove( 'is-open' );
    camTween = null;
    controls.autoRotate = ! reduceMotion && ! stepMode;
  }

  function openSpot( i ) {
    const s = tour.spots[ i ];
    tour.idx = i;
    tour.spots.forEach( ( sp, j ) => sp.dot.classList.toggle( 'is-active', j === i ) );

    // Interior stops: fade every brick that is not part of this component,
    // so it shows through the bricks that are in the way.
    if ( tour.revealRestore ) { tour.revealRestore(); tour.revealRestore = null; }
    if ( s.reveal && s.bricks && s.bricks.length ) {
      const keep = new Set( s.bricks );
      tour.revealRestore = swapDim( ensureBrickData().filter( g => ! keep.has( g ) ) );
    }

    // Fly the camera: keep the current viewing direction, close in on the spot.
    const target = model.localToWorld( s.local.clone() );
    const dir = camera.position.clone().sub( controls.target ).normalize();
    const pos = target.clone().addScaledVector( dir, modelMaxDim * 2.0 );
    camTween = {
      p0: camera.position.clone(), p1: pos,
      t0: controls.target.clone(), t1: target,
      start: performance.now(), dur: reduceMotion ? 1 : 750,
    };

    const card = tour.card;
    card.innerHTML = '';
    const h = document.createElement( 'strong' );
    h.textContent = `${i + 1}. ${s.title}`;
    const p = document.createElement( 'p' );
    p.textContent = s.body;
    const nav = document.createElement( 'div' );
    nav.className = 'viewer-tourcard-nav';
    const prev = viewerButton( '‹', () => openSpot( ( i - 1 + tour.spots.length ) % tour.spots.length ) );
    const next = viewerButton( '›', () => openSpot( ( i + 1 ) % tour.spots.length ) );
    const done = viewerButton( '✕', closeTour );
    prev.setAttribute( 'aria-label', 'Previous stop' );
    next.setAttribute( 'aria-label', 'Next stop' );
    done.setAttribute( 'aria-label', 'End tour' );
    nav.append( prev, next, done );
    card.append( h, p, nav );
    card.classList.add( 'is-open' );
  }

  function stepCamTween() {
    if ( ! camTween ) return;
    const t = Math.min( 1, ( performance.now() - camTween.start ) / camTween.dur );
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow( - 2 * t + 2, 3 ) / 2; // easeInOutCubic
    camera.position.lerpVectors( camTween.p0, camTween.p1, e );
    controls.target.lerpVectors( camTween.t0, camTween.t1, e );
    if ( t >= 1 ) camTween = null;
  }

  let dotFrame = 0;
  const dotRay = new THREE.Raycaster();

  function updateHotspotDots() {
    if ( ! tour || ! tour.open ) return;
    const w = container.clientWidth, h = container.clientHeight;
    const v = new THREE.Vector3();
    const checkOcclusion = ( dotFrame ++ % 8 ) === 0; // raycasts are not free
    for ( const s of tour.spots ) {
      v.copy( s.local );
      model.localToWorld( v );
      if ( checkOcclusion ) {
        // Dim a dot when its component is hidden behind the model from the
        // current angle, so the depth relationship stays readable. An active
        // reveal stop is never dimmed — its blockers are faded out anyway.
        if ( tour.revealRestore && s === tour.spots[ tour.idx ] ) {
          s.dot.classList.remove( 'is-occluded' );
        } else {
          const dist = v.distanceTo( camera.position );
          dotRay.set( camera.position, v.clone().sub( camera.position ).normalize() );
          const hit = dotRay.intersectObject( model, true ).find( i => i.object.isMesh );
          // Generous margin: the anchor sits inside its component, whose own
          // front face must not count as an occluder.
          s.dot.classList.toggle( 'is-occluded', !! hit && hit.distance < dist - modelMaxDim * 0.08 );
        }
      }
      v.project( camera );
      const behind = v.z > 1;
      s.dot.style.display = behind ? 'none' : '';
      if ( ! behind ) {
        s.dot.style.left = ( ( v.x + 1 ) / 2 * w ) + 'px';
        s.dot.style.top = ( ( 1 - v.y ) / 2 * h ) + 'px';
      }
    }
  }

  // ------------------------------------------------------- superposition (ψ)

  function ghostMaterialSet() {
    // One transparent clone per unique source material, per copy, so the two
    // states can fade independently during the collapse. userData.gBase is the
    // idle ghost opacity the collapse animation interpolates from.
    const make = base => {
      const map = new Map();
      return m => {
        if ( ! m || ! m.isMaterial ) return m;
        if ( ! map.has( m ) ) {
          const c = m.clone();
          c.transparent = true;
          c.opacity = base;
          c.depthWrite = false;
          c.userData.gBase = base;
          map.set( m, c );
        }
        return map.get( m );
      };
    };
    // Brick outline edges are kept as faint lines rather than hidden: light
    // bricks otherwise wash out against the light background and appear to be
    // missing from the ghost.
    const makeEdge = () => {
      const map = new Map();
      return m => {
        if ( ! map.has( m ) ) {
          const c = m.clone();
          c.transparent = true;
          c.opacity = 0.3;
          c.userData.gBase = 0.3;
          map.set( m, c );
        }
        return map.get( m );
      };
    };
    return { a: make( 0.45 ), b: make( 0.45 ), edgeA: makeEdge(), edgeB: makeEdge() };
  }

  let ghostToken = 0; // invalidates a twin model still loading

  function toggleSuperposition() {
    if ( ! model || ! TWIN[ slug ] ) return;
    if ( ghost && ! ghost.done ) { measure(); return; }
    // No ghost, or a held measurement result: prepare a fresh superposition
    // (normalizeState tears the held survivor down first).
    normalizeState();
    closeTour();
    hideChip();
    const cfg = TWIN[ slug ];
    const tok = ++ ghostToken;
    loadTwin( modelUrl.replace( slug, cfg.slug ) ).then( twin => {
      if ( tok !== ghostToken || ghost || ! model ) return; // user moved on
      beginSuperposition( twin, cfg );
    } ).catch( () => {} );
  }

  function beginSuperposition( twin, cfg ) {
    controls.autoRotate = false;

    const sets = ghostMaterialSet();
    const origByMesh = new Map();
    const matsA = [], matsB = [];
    const lines = [];

    model.traverse( c => {
      if ( c.isMesh ) {
        origByMesh.set( c, c.material );
        c.material = Array.isArray( c.material ) ? c.material.map( sets.a ) : sets.a( c.material );
        ( Array.isArray( c.material ) ? c.material : [ c.material ] ).forEach( m => matsA.includes( m ) || matsA.push( m ) );
      } else if ( c.isLineSegments || c.isLine ) {
        if ( ! c.visible ) return;
        if ( c.material && c.material.isLineBasicMaterial ) {
          origByMesh.set( c, c.material ); // faint outline so every brick reads
          c.material = sets.edgeA( c.material );
          matsA.includes( c.material ) || matsA.push( c.material );
        } else {
          lines.push( c ); // conditional lines stay hidden
          c.visible = false;
        }
      }
    } );

    // The clone's real materials are remembered so the copy can turn solid if
    // the measurement collapses to the twin.
    const copy = twin.clone( true );
    const copyOrig = new Map();
    const copyHidden = [];
    copy.traverse( c => {
      if ( c.isMesh ) {
        copyOrig.set( c, c.material );
        c.material = Array.isArray( c.material ) ? c.material.map( sets.b ) : sets.b( c.material );
        ( Array.isArray( c.material ) ? c.material : [ c.material ] ).forEach( m => matsB.includes( m ) || matsB.push( m ) );
      } else if ( c.isLineSegments || c.isLine ) {
        if ( c.material && c.material.isLineBasicMaterial ) {
          copyOrig.set( c, c.material );
          c.material = sets.edgeB( c.material );
          matsB.includes( c.material ) || matsB.push( c.material );
        } else {
          c.visible = false;
          copyHidden.push( c );
        }
      }
    } );
    // Both machines stand on the same ground plane.
    copy.position.y += ( twin.userData.size.y - modelSizeY ) / 2;
    scene.add( copy );

    ghost = {
      copy, copyOrig, copyHidden, matsA, matsB, lines, origByMesh,
      start: performance.now(), collapsing: null, done: false, timer: 0,
      nameA: cfg.self, nameB: cfg.twin,
    };

    // If the twin is the bigger machine, ease the camera out to fit it.
    const need = Math.max( modelMaxDim, twin.userData.maxDim );
    const dist = ( need / 2 ) / Math.tan( ( camera.fov / 2 ) * Math.PI / 180 ) * 1.6;
    const cur = camera.position.distanceTo( controls.target );
    if ( dist > cur ) {
      camTween = {
        p0: camera.position.clone(),
        p1: camera.position.clone().sub( controls.target ).multiplyScalar( dist / cur ).add( controls.target ),
        t0: controls.target.clone(), t1: controls.target.clone(),
        start: performance.now(), dur: reduceMotion ? 1 : 600,
      };
    }

    if ( ! psiHint ) {
      psiHint = document.createElement( 'div' );
      psiHint.className = 'viewer-psi-hint';
      container.appendChild( psiHint );
    }
    psiHint.textContent = '0 and 1 at once — click the model to measure.';
    psiHint.classList.add( 'is-open' );
    clearTimeout( psiHintTimer );
    psiHintTimer = setTimeout( () => psiHint.classList.remove( 'is-open' ), 4000 );
  }

  function measure() {
    if ( ! ghost || ghost.collapsing ) return;
    const outcome = Math.random() < 0.5 ? 0 : 1;
    ghost.collapsing = { outcome, start: performance.now(), dur: reduceMotion ? 1 : 550 };
    if ( psiHint ) psiHint.classList.remove( 'is-open' );
  }

  // Tears the superposition down (or cancels a twin still loading) and puts
  // the viewer's own model back. resumeSpin restarts the idle auto-rotate;
  // callers that immediately take over (build, step, explode) pass null.
  function collapseGhost( resumeSpin ) {
    ghostToken ++;
    if ( ! ghost ) return;
    clearTimeout( ghost.timer );
    scene.remove( ghost.copy );
    for ( const [ mesh, mat ] of ghost.origByMesh ) mesh.material = mat;
    for ( const l of ghost.lines ) l.visible = true;
    model.visible = true;
    model.rotation.y = 0;
    ghost = null;
    if ( psiHint ) psiHint.classList.remove( 'is-open' );
    if ( resumeSpin ) controls.autoRotate = ! reduceMotion;
  }

  function stepGhost() {
    if ( ! ghost ) return;
    const now = performance.now();

    if ( ghost.collapsing ) {
      const { outcome, start, dur } = ghost.collapsing;
      const t = Math.min( 1, ( now - start ) / dur );
      const keepMats = outcome === 0 ? ghost.matsA : ghost.matsB;
      const dropMats = outcome === 0 ? ghost.matsB : ghost.matsA;
      for ( const m of keepMats ) m.opacity = m.userData.gBase + ( 1 - m.userData.gBase ) * t;
      for ( const m of dropMats ) m.opacity = m.userData.gBase * ( 1 - t );
      const keepObj = outcome === 0 ? model : ghost.copy;
      keepObj.rotation.y *= ( 1 - t );
      if ( t >= 1 && ! ghost.done ) {
        // The fade runs on ghost materials (transparent, no depth writes),
        // which look x-ray-ish at full opacity — so the survivor snaps back
        // to its real solid materials the moment the collapse completes.
        // The result then STAYS on screen until a new superposition is
        // prepared with the 0/1 button.
        ghost.done = true;
        toast( `Measured: |${outcome}⟩ — it collapsed to ${outcome === 0 ? ghost.nameA : ghost.nameB}. Click again for a new superposition.` );
        if ( psiBtn ) { // draw the eye to the way back in
          psiBtn.classList.remove( 'is-beckoning' );
          void psiBtn.offsetWidth;
          psiBtn.classList.add( 'is-beckoning' );
        }
        if ( outcome === 0 ) {
          collapseGhost( true ); // the survivor IS the viewer's own model
        } else {
          model.visible = false;
          for ( const [ o, m ] of ghost.copyOrig ) o.material = m;
          for ( const l of ghost.copyHidden ) l.visible = true;
          ghost.copy.rotation.y = 0;
          controls.autoRotate = ! reduceMotion;
        }
      }
      return;
    }

    // Idle superposition: the two machines breathe apart around the rest pose
    // (a fixed split for users who prefer reduced motion).
    const t = ( now - ghost.start ) / 1000;
    const spread = reduceMotion ? 0.3 : 0.3 + 0.06 * Math.sin( t * 1.7 );
    model.rotation.y = - spread;
    ghost.copy.rotation.y = spread;
  }

  // ------------------------------------------------------ share & screenshot

  function toast( text ) {
    const el = document.createElement( 'div' );
    el.className = 'viewer-toast';
    el.textContent = text;
    container.appendChild( el );
    requestAnimationFrame( () => el.classList.add( 'is-open' ) );
    setTimeout( () => { el.classList.remove( 'is-open' ); setTimeout( () => el.remove(), 400 ); }, 2600 );
  }

  function screenshot() {
    if ( ! model ) return;
    renderer.render( scene, camera ); // fresh frame: the buffer isn't preserved
    const url = renderer.domElement.toDataURL( 'image/png' );
    const a = document.createElement( 'a' );
    a.href = url;
    a.download = `${slug}.png`;
    a.click();
  }

  function shareView() {
    const f = n => ( Math.round( n * 10 ) / 10 ).toString();
    const v3 = v => [ v.x, v.y, v.z ].map( f ).join( ',' );
    let hash = `#v=${slug}&cp=${v3( camera.position )}&ct=${v3( controls.target )}`;
    if ( stepMode ) hash += `&s=${curStep}`;
    const url = location.origin + location.pathname + hash;
    if ( navigator.clipboard && navigator.clipboard.writeText ) {
      navigator.clipboard.writeText( url ).then(
        () => toast( 'Link to this view copied to clipboard.' ),
        () => toast( url )
      );
    } else {
      toast( url );
    }
  }

  // --------------------------------------------------------------- controls

  function toggleFullscreen() {
    if ( document.fullscreenElement === container ) {
      document.exitFullscreen();
    } else if ( container.requestFullscreen ) {
      container.requestFullscreen();
    }
  }

  function addControls() {
    const bar = document.createElement( 'div' );
    bar.className = 'viewer-controls';
    explodeBtn = viewerButton( '⤢ Explode', toggleExplode );
    // The dedicated superposition viewer stays minimal: no tour, parts or
    // explode — nothing that would tear down a measured state.
    if ( ! isPsiViewer ) {
      if ( ANATOMY[ slug ] ) bar.appendChild( viewerButton( 'ℹ️ Tour', toggleTour ) );
      bar.appendChild( viewerButton( '🧱 Parts', togglePartsPanel ) );
      bar.appendChild( explodeBtn );
    }
    if ( container.dataset.ar ) bar.appendChild( viewerButton( '📱 View in AR', openAR ) );
    if ( container.requestFullscreen ) bar.appendChild( viewerButton( '⛶ Fullscreen', toggleFullscreen ) );

    // Small icon-only extras on their own row.
    const extras = document.createElement( 'div' );
    extras.className = 'viewer-extras';
    if ( TWIN[ slug ] && isPsiViewer ) {
      // Icon: a 0 and a 1 overlapping — both states at once.
      const psi = viewerButton( '', toggleSuperposition );
      psi.classList.add( 'viewer-psi-btn', 'is-beckoning' );
      psi.innerHTML = '<span class="psi-0">0</span><span class="psi-1">1</span>';
      psi.title = 'Superposition: System One and System Two at once — click the model to measure';
      psi.setAttribute( 'aria-label', 'Superposition easter egg' );
      extras.appendChild( psi );
      psiBtn = psi;
    }
    const shot = viewerButton( '📸', screenshot );
    shot.title = 'Save a screenshot of this view';
    shot.setAttribute( 'aria-label', 'Save screenshot' );
    const share = viewerButton( '🔗', shareView );
    share.title = 'Copy a link to this exact view';
    share.setAttribute( 'aria-label', 'Copy link to this view' );
    extras.append( shot, share );

    container.append( bar, extras );

    // Transport bar: play/pause, drag-to-seek, status label, step buttons.
    // The superposition viewer has no build animation, so no transport either.
    if ( ! isPsiViewer ) {
      const transport = document.createElement( 'div' );
      transport.className = 'viewer-transport';
      playBtn = viewerButton( '▶', togglePlay );
      playBtn.classList.add( 'viewer-play' );
      playBtn.setAttribute( 'aria-label', 'Play build animation' );

      // What ▶ and the bar play through: the brick-by-brick film, or the
      // numbered instruction steps (with per-step highlights and parts).
      const mode = document.createElement( 'div' );
      mode.className = 'viewer-mode';
      const mBricks = viewerButton( 'Bricks', () => setPlayMode( 'bricks' ) );
      mBricks.title = 'Play the build brick by brick';
      mBricks.classList.add( 'is-active' );
      const mSteps = viewerButton( 'Steps', () => setPlayMode( 'steps' ) );
      mSteps.title = 'Play or scrub through the numbered building steps — jump straight to any step';
      mode.append( mBricks, mSteps );
      modeBtns = { bricks: mBricks, steps: mSteps };

      scrubber = document.createElement( 'input' );
      scrubber.type = 'range';
      scrubber.min = 0;
      scrubber.max = 1000;
      scrubber.value = 0;
      scrubber.className = 'viewer-scrub';
      scrubber.setAttribute( 'aria-label', 'Build animation progress' );
      scrubber.addEventListener( 'input', onScrubInput );
      scrubber.addEventListener( 'change', onScrubRelease );

      statusLabel = document.createElement( 'span' );
      statusLabel.className = 'viewer-status';
      statusLabel.style.display = 'none';

      const sPrev = viewerButton( '‹', stepPrev );
      sPrev.classList.add( 'viewer-play' );
      sPrev.title = 'Previous brick';
      sPrev.setAttribute( 'aria-label', 'Previous brick' );
      const sNext = viewerButton( '›', stepNext );
      sNext.classList.add( 'viewer-play' );
      sNext.title = 'Next brick';
      sNext.setAttribute( 'aria-label', 'Next brick' );
      stepBtns = { prev: sPrev, next: sNext };

      transport.append( playBtn, mode, scrubber, statusLabel, sPrev, sNext );
      container.appendChild( transport );
    }

    // Click-to-identify (and click-to-measure while in superposition). A click
    // is a pointerup that barely moved, so orbiting never triggers it.
    let downAt = null;
    renderer.domElement.addEventListener( 'pointerdown', e => { downAt = { x: e.clientX, y: e.clientY }; } );
    renderer.domElement.addEventListener( 'pointerup', e => {
      if ( ! downAt ) return;
      const moved = Math.hypot( e.clientX - downAt.x, e.clientY - downAt.y );
      downAt = null;
      if ( moved > 7 ) return;
      if ( ghost && ! ghost.done ) { measure(); return; }
      // On the superposition viewer a click does everything: it measures a
      // live superposition (above) and prepares a fresh one from a held
      // result — no hunting for the 0/1 button.
      if ( isPsiViewer && model ) { toggleSuperposition(); return; }
      identifyAt( e );
    } );

    // The quantum simulator sits right below the 1024-brick model and "runs"
    // on it: every run sends a pulse that ripples through these bricks only.
    if ( slug === 'quantego-two' ) {
      let pulseRestore = null;
      window.addEventListener( 'quantego:pulse', () => {
        container.classList.remove( 'is-pulsing' );
        void container.offsetWidth; // restart the CSS animation
        container.classList.add( 'is-pulsing' );
        // Look inside the cryostat: everything else fades to near-transparent
        // while the golden chandelier lights up amber — in the real machine,
        // that is where the circuit actually runs.
        if ( ! model || ghost ) return;
        // Nothing may hide the flash: a running build assembles instantly
        // (loop disarmed) and an open tour closes. The camera eases back to
        // the default framing — but only if the user hasn't deliberately
        // rotated or zoomed to a view of their own (a tour close-up always
        // resets, since that framing was ours, not theirs).
        if ( buildAnim ) finishBuild();
        restartAt = null;
        const wasTour = tour && tour.open;
        closeTour();
        if ( homeView && ( wasTour || ! viewAdjusted ) ) {
          camTween = {
            p0: camera.position.clone(), p1: homeView.p.clone(),
            t0: controls.target.clone(), t1: homeView.t.clone(),
            start: performance.now(), dur: reduceMotion ? 1 : 450,
          };
          viewAdjusted = false; // back at the default framing
        }
        if ( pulseRestore ) pulseRestore();
        const DUR = 1800;
        // Steps and brick-by-brick stepping show a partial build, often without
        // the chandelier yet: the finished machine shows for the flash and the
        // current step comes back afterwards. A playing step player waits.
        const inSteps = stepMode;
        if ( inSteps ) {
          clearStepFlash(); // its tint would keep the new bricks from fading
          for ( const g of ensureBrickData() ) g.visible = true;
          if ( stepPlayer ) stepPlayer.nextAt = performance.now() + DUR + STEP_PLAY_MS;
        }
        const chan = chandelierBricks();
        const chanSet = new Set( chan );
        const rest = ensureBrickData().filter( g => ! chanSet.has( g ) );
        const GLOW_BASE = 1.2;
        const glow = swapHighlight( chan, 0xffab00, GLOW_BASE );
        const fade = swapDim( rest );
        // The glow throbs like a heartbeat — three beats per run — by
        // modulating the emissive intensity of the highlight clones.
        const mats = new Set();
        for ( const g of chan ) {
          for ( const c of g.children ) {
            if ( ! c.isMesh ) continue;
            ( Array.isArray( c.material ) ? c.material : [ c.material ] )
              .forEach( m => { if ( m && 'emissiveIntensity' in m ) mats.add( m ); } );
          }
        }
        if ( ! reduceMotion ) pulseFx = { mats: [ ...mats ], base: GLOW_BASE, start: performance.now(), dur: DUR };
        const restore = () => {
          glow();
          fade();
          for ( const m of mats ) m.emissiveIntensity = GLOW_BASE; // clones are cached and reused
          pulseFx = null;
          if ( inSteps && stepMode ) {
            if ( curBrick !== null ) setBrick( curBrick );
            else setStep( curStep );
          }
        };
        pulseRestore = restore;
        setTimeout( () => { if ( pulseRestore === restore ) { restore(); pulseRestore = null; } }, DUR );
      } );
    }
  }

  // The chandelier: the pearl-gold stages, lightsaber rods and white platters
  // hanging inside the Cryostat submodel of the System Two model. The colour
  // check walks the whole ancestor chain because a part placed with colour 16
  // ("inherit") gets its colour from the submodel that holds it.
  let chandelier = null;
  function chandelierBricks() {
    if ( ! chandelier ) {
      chandelier = ensureBrickData().filter( g => {
        let inCryostat = false, goldOrWhite = false;
        for ( let a = g; a && a !== scene; a = a.parent ) {
          const code = a.userData ? String( a.userData.colorCode ) : '';
          if ( code === '297' || code === '15' ) goldOrWhite = true; // Pearl_Gold, White
          if ( a.name && /cryostat/i.test( a.name ) ) inCryostat = true;
        }
        return inCryostat && goldOrWhite;
      } );
    }
    return chandelier;
  }

  // Opens a lightweight overlay with <model-viewer>; on a phone its AR button
  // places the model in the room (GLB for Android/WebXR, USDZ for iOS Quick
  // Look). The model file is only fetched now, on demand.
  function openAR() {
    const overlay = document.createElement( 'div' );
    overlay.className = 'ar-overlay';

    const mv = document.createElement( 'model-viewer' );
    mv.className = 'ar-viewer';
    mv.setAttribute( 'src', container.dataset.ar );
    if ( container.dataset.arIos ) mv.setAttribute( 'ios-src', container.dataset.arIos );
    mv.setAttribute( 'ar', '' );
    mv.setAttribute( 'ar-modes', 'webxr scene-viewer quick-look' );
    mv.setAttribute( 'camera-controls', '' );
    mv.setAttribute( 'auto-rotate', '' );
    mv.setAttribute( 'shadow-intensity', '1' );

    const hint = document.createElement( 'p' );
    hint.className = 'ar-hint';
    hint.textContent = 'Drag to rotate. On a phone or tablet, tap the AR icon to place this model in your room.';

    const close = viewerButton( '✕ Close', () => overlay.remove() );
    close.classList.add( 'ar-close' );

    overlay.append( close, mv, hint );
    overlay.addEventListener( 'click', e => { if ( e.target === overlay ) overlay.remove(); } );
    document.body.appendChild( overlay );
    ensureModelViewer();
  }

  // Eases the chandelier glow up and down while a circuit-run pulse is live.
  function stepPulseFx() {
    if ( ! pulseFx ) return;
    const t = ( performance.now() - pulseFx.start ) / pulseFx.dur;
    if ( t >= 1 ) {
      for ( const m of pulseFx.mats ) m.emissiveIntensity = pulseFx.base;
      pulseFx = null;
      return;
    }
    const throb = 0.55 + 0.75 * Math.abs( Math.sin( t * Math.PI * 3 ) ); // three beats
    for ( const m of pulseFx.mats ) m.emissiveIntensity = pulseFx.base * throb;
  }

  function renderLoop() {
    if ( ! running ) return;
    requestAnimationFrame( renderLoop );
    if ( restartAt !== null && ! buildAnim && visible && performance.now() >= restartAt ) {
      restartAt = null;
      playBuild();
    }
    stepBuildAnim();
    stepStepPlayer();
    stepExplode();
    stepGhost();
    stepCamTween();
    stepPulseFx();
    controls.update();
    renderer.render( scene, camera );
    updateHotspotDots();
  }

  function start() {
    if ( running ) return;
    running = true;
    renderLoop();
  }

  function stop() {
    running = false;
  }

  // Pause rendering and the build timer when the viewer scrolls offscreen.
  const visObserver = new IntersectionObserver( entries => {
    visible = entries[ 0 ].isIntersecting;
    if ( visible ) { start(); maybeAutoPlay(); } else stop();
  }, { threshold: 0.05 } );
  visObserver.observe( container );

  const ro = new ResizeObserver( () => {
    const w = container.clientWidth, h = container.clientHeight;
    if ( w === 0 || h === 0 ) return;
    renderer.setSize( w, h );
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  } );
  ro.observe( container );

  return renderer;
}

// Loads several models into one scene at their true relative scale (LDraw units
// are shared across models) and lines them up so you can compare their sizes.
function createCompareViewer( container, urls ) {
  const reduceMotion = window.matchMedia && window.matchMedia( '(prefers-reduced-motion: reduce)' ).matches;

  const renderer = new THREE.WebGLRenderer( { antialias: true, alpha: true } );
  renderer.setPixelRatio( Math.min( window.devicePixelRatio, 2 ) );
  renderer.setSize( container.clientWidth, container.clientHeight );
  container.appendChild( renderer.domElement );

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera( 45, container.clientWidth / container.clientHeight, 1, 1e6 );
  camera.position.set( 200, 150, 250 );

  scene.add( new THREE.HemisphereLight( 0xffffff, 0x4a5a6a, 2.4 ) );
  const dir = new THREE.DirectionalLight( 0xffffff, 2.0 );
  dir.position.set( 1, 1.6, 1.2 );
  scene.add( dir );

  const controls = new OrbitControls( camera, renderer.domElement );
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = ! reduceMotion;
  controls.autoRotateSpeed = 0.8;

  const holder = new THREE.Group();
  scene.add( holder );
  const loaded = new Array( urls.length ).fill( null );
  let running = false;
  let bricks = null; // flat build sequence: model 0's bricks, then model 1's, …
  let buildAnim = null;
  let scrubber = null;
  let playBtn = null;
  let restartAt = null; // timestamp to auto-replay at (endless loop), or null
  let hasAutoPlayed = false;

  let boxes = []; // boxes[k]: bounding box of models 0..k at rest
  let views = []; // views[k]: framing of boxes[k] (fitView), redone on resize
  let viewIndex = 0; // the camera eases toward views[viewIndex]
  let userMoved = false; // the visitor dragged or zoomed: stop following until the next build
  let pointerDown = false;
  let lastFrame = 0;

  const LOOP_DELAY = 3000; // ms to hold the finished row before looping
  const FIT_MARGIN = 1.1; // room around the framed models
  const VIEW_DIR = new THREE.Vector3( 0.25, 0.4, 1 ).normalize();
  const FOLLOW = 0.04; // share of the way the camera moves per 1/60 s
  const DROP = 3.5; // bricks fall from this many frame heights up (offscreen)
  const MODEL_GAP = 600; // ms pause after a model finishes before the next starts

  container.classList.add( 'is-loading' );
  urls.forEach( ( url, i ) => {
    const loader = new LDrawLoader();
    loader.smoothNormals = false; // keep the combined (incl. 1024) scene snappy
    loader.load( url, g => { mergePartGroups( g ); loaded[ i ] = g; if ( loaded.every( Boolean ) ) layout(); },
      undefined, err => console.error( 'LDraw compare load failed for', url, err ) );
  } );

  function layout() {
    container.classList.remove( 'is-loading' );
    const box = new THREE.Box3();
    let cursor = 0, gap = 0;

    loaded.forEach( g => {
      g.rotation.x = Math.PI; // LDraw is Y-down
      g.updateMatrixWorld( true );
      box.setFromObject( g );
      const size = box.getSize( new THREE.Vector3() );
      gap = Math.max( gap, size.x * 0.18 );
      // Sit on the ground (min.y -> 0), butt the left edge against the cursor,
      // and line up the front edges (max.z, the face nearest the camera) at z=0.
      g.position.y += - box.min.y;
      g.position.x += cursor - box.min.x;
      g.position.z += - box.max.z;
      holder.add( g );
      cursor += size.x + gap;
    } );

    // Centre the whole row on the origin.
    const total = cursor - gap;
    holder.position.x = - total / 2;

    holder.updateMatrixWorld( true );
    // boxes[k] holds models 0..k, so the build can zoom out model by model.
    const upTo = new THREE.Box3();
    boxes = loaded.map( g => upTo.union( new THREE.Box3().setFromObject( g ) ).clone() );
    const s = upTo.getSize( new THREE.Vector3() );
    const maxDim = Math.max( s.x, s.y, s.z );
    camera.near = maxDim / 200;
    camera.far = maxDim * 200;
    camera.updateProjectionMatrix();
    viewIndex = boxes.length - 1;
    views = boxes.map( fitView );
    const first = views[ viewIndex ];
    controls.target.copy( first.target );
    camera.position.copy( first.target ).addScaledVector( VIEW_DIR, first.dist );

    addCompareControls();
    maybeAutoPlay();
  }

  // Orbit target and camera distance that fit `box` in the view, seen along
  // VIEW_DIR. Each corner needs dist >= its depth toward the camera plus its
  // sideways (or vertical) offset over the tangent of the half field of view.
  function fitView( box ) {
    const c = box.getCenter( new THREE.Vector3() );
    const tanV = Math.tan( ( camera.fov / 2 ) * Math.PI / 180 ) / FIT_MARGIN;
    const tanH = tanV * camera.aspect;
    const right = new THREE.Vector3( 0, 1, 0 ).cross( VIEW_DIR ).normalize();
    const up = VIEW_DIR.clone().cross( right );
    const d = new THREE.Vector3();
    let dist = 0;
    for ( let i = 0; i < 8; i ++ ) {
      d.set( i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z ).sub( c );
      const depth = d.dot( VIEW_DIR );
      dist = Math.max( dist, depth + Math.abs( d.dot( right ) ) / tanH, depth + Math.abs( d.dot( up ) ) / tanV );
    }
    return { target: c, dist };
  }

  // Eases target and distance toward `view`, keeping the viewing direction, so
  // it runs alongside the idle spin.
  const offset = new THREE.Vector3();
  function followView( view, t ) {
    offset.subVectors( camera.position, controls.target );
    const len = offset.length();
    controls.target.lerp( view.target, t );
    camera.position.copy( controls.target ).addScaledVector( offset, ( len + ( view.dist - len ) * t ) / len );
  }

  // Each brick is the group directly holding a mesh + outline edges. Gather them
  // across all models into one sequence — model 0 first, then 1, then 2 — each in
  // its own build-step order, so the row assembles one model after another.
  function collectBricks() {
    if ( bricks ) return bricks;
    const worldUp = new THREE.Vector3( 0, 1, 0 );
    const seq = [];
    holder.updateWorldMatrix( true, true );
    loaded.forEach( ( g, mi ) => {
      const seen = new Set();
      const arr = [];
      g.traverse( c => {
        if ( ! ( c.isMesh || c.isLineSegments || c.isLine ) ) return;
        const grp = c.parent;
        if ( ! grp || seen.has( grp ) ) return;
        seen.add( grp );
        const invParent = grp.parent.getWorldQuaternion( new THREE.Quaternion() ).invert();
        grp.userData.restPos = grp.position.clone();
        grp.userData.upLocal = worldUp.clone().applyQuaternion( invParent ).normalize();
        grp.userData.step = buildingStepOf( grp );
        grp.userData.modelIndex = mi;
        arr.push( grp );
      } );
      arr.sort( ( a, b ) => a.userData.step - b.userData.step ); // stable within a model
      arr.forEach( grp => seq.push( grp ) );
    } );
    bricks = seq;
    return seq;
  }

  function ensureCompareTimeline() {
    if ( buildAnim ) return buildAnim;
    const seq = collectBricks();
    if ( seq.length <= 1 ) return null;
    const stagger = THREE.MathUtils.clamp( 8000 / seq.length, 6, 60 );
    const fallDur = 1000; // a touch longer so the higher drop stays graceful
    // Each model's bricks fall from above the frame that shows it.
    const drops = boxes.map( b => reduceMotion ? 0 : ( b.max.y - b.min.y ) * DROP );

    // Per-brick start time. Bricks within a model cascade `stagger` apart, but a
    // new model only begins once the previous one has fully landed (+ a gap), so
    // the models assemble strictly one after another.
    let t = 0, prev = null;
    for ( const g of seq ) {
      if ( prev && g.userData.modelIndex !== prev.userData.modelIndex ) {
        t = prev.userData.t0 + fallDur + MODEL_GAP;
      }
      g.userData.t0 = t;
      prev = g;
      t += stagger;
    }
    const totalDur = seq[ seq.length - 1 ].userData.t0 + fallDur;

    buildAnim = { bricks: seq, stagger, fallDur, drops, totalDur, startTime: performance.now(), scrubbing: false, paused: false, progress: 0 };
    controls.autoRotate = false;
    return buildAnim;
  }

  function playBuild() {
    finishBuild();
    userMoved = false; // every run of the build follows the models again
    const a = ensureCompareTimeline();
    if ( ! a ) return;
    a.startTime = performance.now();
    a.scrubbing = false;
    a.paused = false;
    a.progress = 0;
    restartAt = null;
    updatePlayBtn();
  }

  function applyBuildAt( elapsed ) {
    const { bricks: seq, fallDur, drops } = buildAnim;
    viewIndex = 0;
    for ( let i = 0; i < seq.length; i ++ ) {
      const g = seq[ i ];
      const e = elapsed - g.userData.t0;
      if ( e < 0 ) { g.visible = false; continue; }
      g.visible = true;
      viewIndex = g.userData.modelIndex; // seq is in model order: frame every model that has started
      const dropHeight = drops[ g.userData.modelIndex ];
      if ( dropHeight > 0 ) {
        const t = Math.min( 1, e / fallDur );
        const h = dropHeight * ( 1 - t * t );
        g.position.copy( g.userData.restPos ).addScaledVector( g.userData.upLocal, h );
      }
    }
  }

  function stepBuild() {
    if ( ! buildAnim ) return;
    const a = buildAnim;
    const held = a.scrubbing || a.paused;
    let elapsed;
    if ( held ) {
      elapsed = a.progress * a.totalDur;
    } else {
      elapsed = performance.now() - a.startTime;
      a.progress = Math.min( 1, elapsed / a.totalDur );
    }
    applyBuildAt( Math.min( elapsed, a.totalDur ) );
    if ( scrubber && ! a.scrubbing ) scrubber.value = Math.min( 1, elapsed / a.totalDur ) * 1000;
    if ( ! held && elapsed >= a.totalDur ) {
      finishBuild();
      if ( ! reduceMotion ) restartAt = performance.now() + LOOP_DELAY; // endless loop
    }
  }

  function maybeAutoPlay() {
    if ( hasAutoPlayed || reduceMotion || ! running || ! loaded.every( Boolean ) ) return;
    hasAutoPlayed = true;
    playBuild();
  }

  function finishBuild() {
    buildAnim = null;
    if ( scrubber ) scrubber.value = 0;
    loaded.forEach( g => g.traverse( c => {
      if ( c.isMesh || c.isLineSegments || c.isLine ) c.visible = true;
      else if ( c.isGroup ) {
        c.visible = true;
        if ( c.userData.restPos ) c.position.copy( c.userData.restPos );
      }
    } ) );
    controls.autoRotate = ! reduceMotion;
    viewIndex = boxes.length - 1;
    updatePlayBtn();
  }

  function togglePlay() {
    if ( ! loaded.every( Boolean ) ) return;
    if ( ! buildAnim ) { playBuild(); return; }
    if ( buildAnim.paused ) {
      buildAnim.paused = false;
      buildAnim.startTime = performance.now() - buildAnim.progress * buildAnim.totalDur;
    } else {
      buildAnim.paused = true;
    }
    updatePlayBtn();
  }

  function updatePlayBtn() {
    if ( ! playBtn ) return;
    const playing = buildAnim && ! buildAnim.paused && ! buildAnim.scrubbing;
    playBtn.textContent = playing ? '⏸' : '▶';
    playBtn.setAttribute( 'aria-label', playing ? 'Pause' : 'Play build animation' );
  }

  function onScrubInput() {
    const a = ensureCompareTimeline();
    if ( ! a ) return;
    a.scrubbing = true;
    a.progress = scrubber.value / 1000;
    restartAt = null; // user took control; stop the auto-loop
    updatePlayBtn();
  }

  function onScrubRelease() {
    const a = buildAnim;
    if ( ! a ) return;
    const p = scrubber.value / 1000;
    a.progress = p;
    a.scrubbing = false;
    if ( p >= 1 && ! a.paused ) { finishBuild(); return; }
    if ( ! a.paused ) a.startTime = performance.now() - p * a.totalDur;
    updatePlayBtn();
  }

  function toggleFullscreen() {
    if ( document.fullscreenElement === container ) document.exitFullscreen();
    else if ( container.requestFullscreen ) container.requestFullscreen();
  }

  function addCompareControls() {
    if ( playBtn ) return; // already added

    if ( container.requestFullscreen ) {
      const bar = document.createElement( 'div' );
      bar.className = 'viewer-controls';
      bar.appendChild( viewerButton( '⛶ Fullscreen', toggleFullscreen ) );
      container.appendChild( bar );
    }

    const transport = document.createElement( 'div' );
    transport.className = 'viewer-transport';
    playBtn = viewerButton( '▶', togglePlay );
    playBtn.classList.add( 'viewer-play' );
    playBtn.setAttribute( 'aria-label', 'Play build animation' );
    scrubber = document.createElement( 'input' );
    scrubber.type = 'range';
    scrubber.min = 0;
    scrubber.max = 1000;
    scrubber.value = 0;
    scrubber.className = 'viewer-scrub';
    scrubber.setAttribute( 'aria-label', 'Build animation progress' );
    scrubber.addEventListener( 'input', onScrubInput );
    scrubber.addEventListener( 'change', onScrubRelease );
    transport.append( playBtn, scrubber );
    container.appendChild( transport );

    // A click (not a drag) pauses or resumes the idle spin.
    let downAt = null;
    renderer.domElement.addEventListener( 'pointerdown', e => { downAt = { x: e.clientX, y: e.clientY }; pointerDown = true; } );
    renderer.domElement.addEventListener( 'pointercancel', () => { pointerDown = false; } );
    renderer.domElement.addEventListener( 'wheel', () => { userMoved = true; }, { passive: true } ); // zoom
    renderer.domElement.addEventListener( 'pointerup', e => {
      if ( ! downAt ) return;
      const moved = Math.hypot( e.clientX - downAt.x, e.clientY - downAt.y );
      downAt = null;
      pointerDown = false;
      if ( moved > 7 ) userMoved = true; // a drag or pinch, not a tap
      if ( moved > 7 || buildAnim ) return;
      controls.autoRotate = ! controls.autoRotate;
    } );
  }

  function renderLoop() {
    if ( ! running ) return;
    requestAnimationFrame( renderLoop );
    if ( restartAt !== null && ! buildAnim && performance.now() >= restartAt ) {
      restartAt = null;
      playBuild();
    }
    stepBuild();
    const now = performance.now();
    const frames = Math.min( 10, ( now - ( lastFrame || now ) ) / ( 1000 / 60 ) );
    lastFrame = now;
    if ( views.length && ! userMoved && ! pointerDown ) {
      followView( views[ viewIndex ], reduceMotion ? 1 : 1 - Math.pow( 1 - FOLLOW, frames ) );
    }
    controls.update();
    renderer.render( scene, camera );
  }

  new IntersectionObserver( entries => {
    running = entries[ 0 ].isIntersecting;
    if ( running ) { renderLoop(); maybeAutoPlay(); }
  }, { threshold: 0.02 } ).observe( container );

  new ResizeObserver( () => {
    const w = container.clientWidth, h = container.clientHeight;
    if ( w === 0 || h === 0 ) return;
    renderer.setSize( w, h );
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    views = boxes.map( fitView );
  } ).observe( container );

  return renderer;
}

function initAll() {
  // Every link that leads away from the page opens in a new tab, so the
  // interactive viewers (and a half-built circuit) are never lost to a click.
  for ( const a of document.querySelectorAll( 'a[href]' ) ) {
    const href = a.getAttribute( 'href' ) || '';
    if ( ! href || href.startsWith( '#' ) ) continue;
    a.target = '_blank';
    a.rel = 'noopener';
  }

  // Viewers are built when they come near the screen and never torn down (that
  // would lose the visitor's camera, step and tour). But a viewer far from the
  // screen gives up its WebGL context, and with it the GPU copy of its model,
  // so a phone holds only the nearby models on the GPU. three.js uploads
  // everything again when the context is restored.
  const BUILD_MARGIN = '200px';
  const RELEASE_MARGIN = '300% 0px'; // must stay larger than BUILD_MARGIN
  const renderers = new Map(); // container -> its WebGLRenderer
  const released = new Set();
  const far = new IntersectionObserver( entries => {
    for ( const { target: el, isIntersecting } of entries ) {
      const r = renderers.get( el );
      if ( isIntersecting && released.has( el ) ) { released.delete( el ); r.forceContextRestore(); }
      else if ( ! isIntersecting && ! released.has( el ) ) { released.add( el ); r.forceContextLoss(); }
    }
  }, { rootMargin: RELEASE_MARGIN } );
  const build = ( el, observer, create ) => {
    observer.unobserve( el );
    renderers.set( el, create() );
    far.observe( el );
  };

  const lazy = new IntersectionObserver( ( entries, observer ) => {
    for ( const entry of entries ) {
      if ( entry.isIntersecting ) build( entry.target, observer, () => createViewer( entry.target, entry.target.dataset.model ) );
    }
  }, { rootMargin: BUILD_MARGIN } );

  document.querySelectorAll( '.viewer[data-model]' ).forEach( el => lazy.observe( el ) );

  // The comparison builds all three models, the 1024-brick one included (seconds
  // of main-thread work on a phone). It sits just below the first screen, so it
  // starts once a quarter of it is in view, not 200 px ahead like the others.
  const lazyCompare = new IntersectionObserver( ( entries, observer ) => {
    for ( const entry of entries ) {
      if ( ! entry.isIntersecting ) continue;
      const el = entry.target;
      build( el, observer, () => createCompareViewer( el, el.dataset.models.split( ',' ).map( s => s.trim() ).filter( Boolean ) ) );
    }
  }, { threshold: 0.25 } );
  document.querySelectorAll( '.viewer-compare[data-models]' ).forEach( el => lazyCompare.observe( el ) );

  // A shared deep link must instantiate its viewer even before it's scrolled to.
  if ( pendingShare ) {
    const el = [ ...document.querySelectorAll( '.viewer[data-model]' ) ]
      .find( el => ( el.dataset.model || '' ).includes( pendingShare.v ) );
    if ( el ) build( el, lazy, () => createViewer( el, el.dataset.model ) );
  }

  // The quantum circuit simulator is its own module, fetched only when the
  // page actually contains one.
  if ( document.querySelector( '.qsim' ) ) import( './qsim.js' ).then( m => m.initAll() );
}

if ( document.readyState === 'loading' ) {
  document.addEventListener( 'DOMContentLoaded', initAll );
} else {
  initAll();
}
