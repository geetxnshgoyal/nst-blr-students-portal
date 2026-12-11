const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createFlightSearch } = require('./flight-search');
const { stubProvider, aeroDataBoxProvider, blrAodbProvider, fallbackProvider, isValidFlightDate } = require('./flight-provider');
const { recordBoard, scheduleLookup } = require('./flight-schedule');

const now = Date.parse('2026-12-11T10:00:00+05:30');
function memoryStore() {
    const rows = new Map();
    return {
        get: async id => rows.get(id) || null,
        set: async (id, value) => rows.set(id, value),
        list: async () => [...rows.values()]
    };
}

function liveProvider() {
    const stub = stubProvider();
    return {
        name: 'skyscanner',
        lookup: async () => null,
        searchArrivals: async () => [],
        searchDepartures: async () => [],
        listBoard: async (date, direction) => direction === 'Departure'
            ? stub.searchDepartures('DEL', date)
            : stub.searchArrivals('DEL', date)
    };
}

test('future city searches learn real board observations and label estimates in both directions', async () => {
    const search = createFlightSearch(liveProvider(), memoryStore(), { now: () => now });
    for (const direction of ['Arrival', 'Departure']) {
        const results = await search.search('DEL', '2027-01-08', direction);
        assert.ok(results.length > 0);
        assert.ok(results.every(flight => flight.estimated && flight.source === 'schedule'));
        const lookedUp = await search.lookup(results[0].number, '2027-01-08', direction);
        assert.equal(lookedUp.number, results[0].number);
        assert.equal(lookedUp.direction, direction.toLowerCase());
        assert.equal(lookedUp.date, '2027-01-08');
    }
});

test('fresh observations remain usable for trips more than 21 days ahead', async () => {
    const store = memoryStore();
    const flight = await stubProvider().lookup('6E505', '2026-12-11');
    await recordBoard(store, [flight], { now });
    const estimated = await scheduleLookup(store, '6E505', '2027-01-08', 'Arrival', { now });
    assert.ok(estimated);
    assert.equal(estimated.date, '2027-01-08');
    assert.equal(estimated.estimated, true);
});

test('stale observations are rejected even for a nearby flight date', async () => {
    const store = memoryStore();
    const flight = await stubProvider().lookup('6E505', '2026-11-01');
    await recordBoard(store, [flight], { now: now - 40 * 86400000 });
    assert.equal(await scheduleLookup(store, '6E505', '2026-12-12', 'Arrival', { now }), null);
});

test('near-term cancelled or missing flights are not replaced with timetable guesses', async () => {
    const provider = liveProvider();
    provider.listBoard = async () => { throw new Error('must not use timetable'); };
    const search = createFlightSearch(provider, memoryStore(), { now: () => now });
    assert.deepEqual(await search.search('DEL', '2026-12-12'), []);
    assert.equal(await search.lookup('6E505', '2026-12-12'), null);
});

test('future lookups can use stored observations during an upstream outage', async () => {
    const store = memoryStore();
    await recordBoard(store, await stubProvider().searchArrivals('DEL', '2026-12-11'), { now });
    const provider = liveProvider();
    provider.lookup = provider.listBoard = async () => { throw new Error('offline'); };
    const search = createFlightSearch(provider, store, { now: () => now });
    assert.equal((await search.lookup('6e 505', '2026-12-23')).estimated, true);
    assert.ok((await search.search('DEL', '2026-12-23')).length > 0);
});

test('concurrent future searches share one board load and unknown cities get no invented flights', async () => {
    const provider = liveProvider();
    const listBoard = provider.listBoard;
    let calls = 0;
    provider.listBoard = async (...args) => { calls += 1; return listBoard(...args); };
    const search = createFlightSearch(provider, memoryStore(), { now: () => now });
    await Promise.all([search.search('DEL', '2026-12-23'), search.search('DEL', '2027-01-08')]);
    assert.equal(calls, 1);
    assert.deepEqual(await search.search('JAI', '2026-12-23'), []);
});

test('flight dates reject impossible calendar dates', () => {
    assert.equal(isValidFlightDate('2026-02-31'), false);
    assert.equal(isValidFlightDate('2026-12-23'), true);
    assert.equal(isValidFlightDate('2027-01-08'), true);
});

test('a denied upstream falls back to another provider and has a retry cooldown', async () => {
    let attempts = 0;
    let current = now;
    const denied = { name: 'denied', listBoard: async () => {
        attempts += 1;
        throw new Error('Skyscanner board failed (403)');
    } };
    const available = { name: 'airport', listBoard: async () => [{ number: '6E505' }] };
    const provider = fallbackProvider([denied, available], { now: () => current, cooldownMs: 60000 });
    assert.equal((await provider.listBoard('2026-12-11'))[0].number, '6E505');
    await provider.listBoard('2026-12-11');
    assert.equal(attempts, 1);
    current += 60001;
    await provider.listBoard('2026-12-11');
    assert.equal(attempts, 2);
});

test('airport provider lists both complete boards for timetable learning', async () => {
    const urls = [];
    const provider = blrAodbProvider({ fetchImpl: async url => {
        urls.push(url);
        return { ok: true, json: async () => ({ data: [{
            flightNumber: '6E505', scheduledDate: '202612110900',
            originAirport: { code: 'DEL' }, destinationAirport: { code: 'DEL' }
        }] }) };
    } });
    const arriving = await provider.listBoard('2026-12-11', 'Arrival');
    const departing = await provider.listBoard('2026-12-11', 'Departure');
    assert.equal(arriving[0].destination.code, 'BLR');
    assert.equal(departing[0].origin.code, 'BLR');
    assert.ok(Number.isFinite(arriving[0].scheduledArrival));
    assert.ok(Number.isFinite(departing[0].scheduledDeparture));
    assert.ok(urls[0].endsWith('/20261211/Arrival'));
    assert.ok(urls[1].endsWith('/20261211/Departure'));
    // The real airport endpoint can ignore the requested date. Its timestamp
    // must take precedence over the date we put in the normalized object.
    assert.deepEqual(await provider.listBoard('2026-12-23', 'Departure'), []);
    assert.deepEqual(await provider.searchDepartures('DEL', '2026-12-23'), []);
    assert.equal(await provider.lookup('6E505', '2026-12-23', 'Departure'), null);
});

test('blocked providers plus a stale timetable report unavailability instead of empty search results', async () => {
    const store = memoryStore();
    await recordBoard(store, await stubProvider().searchArrivals('DEL', '2026-09-03'));
    const provider = liveProvider();
    provider.lookup = provider.listBoard = async () => { throw new Error('upstream denied'); };
    const search = createFlightSearch(provider, store, { now: () => now });
    await assert.rejects(search.search('DEL', '2026-12-23'), /upstream denied/);
    await assert.rejects(search.lookup('6E505', '2026-12-23'), /upstream denied/);
});

test('a current-day upstream outage can use only freshly observed, clearly labelled estimates', async () => {
    const store = memoryStore();
    await recordBoard(store, await stubProvider().searchArrivals('DEL', '2026-12-11'), { now });
    const provider = liveProvider();
    provider.lookup = provider.listBoard = provider.searchArrivals = async () => { throw new Error('upstream denied'); };
    const search = createFlightSearch(provider, store, { now: () => now });
    const results = await search.search('DEL', '2026-12-11');
    assert.ok(results.length);
    assert.ok(results.every(flight => flight.estimated && flight.source === 'schedule'));
    assert.equal((await search.lookup('6E505', '2026-12-11')).estimated, true);

    const staleForToday = memoryStore();
    await recordBoard(staleForToday, await stubProvider().searchArrivals('DEL', '2026-12-10'));
    const unavailable = createFlightSearch(provider, staleForToday, { now: () => now });
    await assert.rejects(unavailable.search('DEL', '2026-12-11'), /upstream denied/);
});

test('live-only providers are never asked to resolve a future flight number', async () => {
    const provider = liveProvider();
    provider.supportsFutureDates = false;
    provider.lookup = async () => { throw new Error('must not query a live-only provider for future dates'); };
    const search = createFlightSearch(provider, memoryStore(), { now: () => now });
    for (const [date, direction] of [['2026-12-23', 'Departure'], ['2027-01-08', 'Arrival']]) {
        const flight = await search.lookup('6E505', date, direction);
        assert.equal(flight.estimated, true);
        const time = direction === 'Departure' ? flight.scheduledDeparture : flight.scheduledArrival;
        assert.equal(new Date(time + 5.5 * 3600000).toISOString().slice(0, 10), date);
    }
});

test('a live response labelled with the requested date is rejected when its timestamp is for today', async () => {
    const provider = liveProvider();
    provider.lookup = async (number, date, direction) => ({
        ...await stubProvider().lookup(number, '2026-12-11', direction), date
    });
    const search = createFlightSearch(provider, memoryStore(), { now: () => now });
    const flight = await search.lookup('6E505', '2027-01-08', 'Departure');
    assert.equal(flight.estimated, true);
    assert.equal(new Date(flight.scheduledDeparture + 5.5 * 3600000).toISOString().slice(0, 10), '2027-01-08');
});

test('tomorrow skips a today-only source and uses fresh estimates if the other provider is down', async () => {
    const stub = stubProvider();
    const airport = {
        name: 'airport', supportsFutureDates: false, liveWindowDays: 0,
        listBoard: (date, direction) => direction === 'Departure'
            ? stub.searchDepartures('DEL', date) : stub.searchArrivals('DEL', date),
        searchDepartures: async () => { throw new Error('must not query tomorrow on a today-only source'); },
        lookup: async () => { throw new Error('must not query tomorrow on a today-only source'); }
    };
    const denied = {
        name: 'denied', supportsFutureDates: false, liveWindowDays: 1,
        searchDepartures: async () => { throw new Error('403'); },
        lookup: async () => { throw new Error('403'); }
    };
    const provider = fallbackProvider([airport, denied], { now: () => now });
    const search = createFlightSearch(provider, memoryStore(), { now: () => now });
    assert.ok((await search.search('DEL', '2026-12-12', 'Departure')).every(flight => flight.estimated));
    assert.equal((await search.lookup('6E505', '2026-12-12', 'Departure')).estimated, true);
});

test('AeroDataBox supports departure search and selects the BLR departure leg on lookup', async () => {
    const outbound = {
        number: '6E 505', airline: { name: 'IndiGo' }, status: 'Expected',
        departure: { airport: { iata: 'BLR' }, scheduledTime: { utc: '2026-12-23T07:00:00Z' }, terminal: '2' },
        arrival: { airport: { iata: 'DEL' }, scheduledTime: { utc: '2026-12-23T10:00:00Z' }, terminal: '1' }
    };
    const unrelated = {
        ...outbound, departure: { ...outbound.departure, airport: { iata: 'BOM' } }
    };
    const calls = [];
    const provider = aeroDataBoxProvider('test-key', { minGapMs: 0, fetchImpl: async url => {
        calls.push(url);
        const data = url.includes('/flights/number/') ? [unrelated, outbound]
            : { departures: url.includes('T00:00') ? [outbound] : [] };
        return { ok: true, status: 200, json: async () => data };
    } });
    const flights = await provider.searchDepartures('DEL', '2026-12-23');
    assert.equal(flights.length, 1);
    assert.equal(flights[0].origin.code, 'BLR');
    assert.equal(flights[0].terminal, '2');
    assert.ok(calls.every(url => url.includes('direction=Departure')));
    const flight = await provider.lookup('6E505', '2026-12-23', 'Departure');
    assert.equal(flight.origin.code, 'BLR');
    assert.ok(Number.isFinite(flight.scheduledDeparture));
    assert.equal(flight.terminal, '2');
});
