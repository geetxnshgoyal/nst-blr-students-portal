const { recordBoard, scheduleLookup, scheduleId, istParts } = require('./flight-schedule');
const { normaliseFlightNumber, isDomesticFlight, isSupportedCarrier, isFlightOnDate } = require('./flight-provider');

// The live feed only covers the near present. Beyond that, offer explicitly
// labelled timetable estimates using observations, never invented fixtures.
function createFlightSearch(provider, store, { now = Date.now, cacheMs = 5 * 60000 } = {}) {
    const schedules = new Map();
    const beyondLiveWindow = date => date > istParts(now() + (provider.liveWindowDays ?? 1) * 86400000).date;

    async function scheduleStore(direction) {
        const hit = schedules.get(direction);
        if (hit && now() - hit.at < cacheMs) return hit.promise;
        const promise = (async () => {
            const records = new Map((await store.list()).map(record => [
                scheduleId(record.number, record.direction), record
            ]));
            const memory = {
                get: async id => records.get(id) || null,
                set: async (id, record) => records.set(id, record),
                list: async () => [...records.values()]
            };
            if (provider.listBoard) {
                try {
                    const board = await provider.listBoard(istParts(now()).date, direction);
                    // Learn in memory for this search; the nightly job persists
                    // observations. A first visit need not wait for that job.
                    await recordBoard(memory, board, { now: now() });
                } catch (error) {
                    memory.upstreamError = error;
                    if (!records.size) throw error;
                }
            }
            return memory;
        })();
        schedules.set(direction, { at: now(), promise });
        try {
            return await promise;
        } catch (error) {
            schedules.delete(direction);
            throw error;
        }
    }

    async function lookup(number, date, direction = 'Arrival') {
        const future = beyondLiveWindow(date);
        let liveError;
        if (!future || provider.supportsFutureDates !== false) {
            try {
                const live = await provider.lookup(number, date, direction);
                if (live && isFlightOnDate(live, date, direction)) return live;
                if (live) throw new Error('Flight provider returned a different travel date');
            } catch (error) {
                liveError = error;
            }
        }
        if (future || liveError) {
            const memory = await scheduleStore(direction);
            const estimated = await scheduleLookup(memory, normaliseFlightNumber(number), date, direction, { now: now() });
            // During an outage, today's freshly observed timetable is still
            // useful as an explicitly labelled estimate, never live status.
            if (estimated && (future || estimated.lastSeen >= istParts(now()).date)) return estimated;
            if (memory.upstreamError) throw memory.upstreamError;
        }
        if (liveError) throw liveError;
        return null;
    }

    async function search(city, date, direction = 'Arrival') {
        const outbound = direction === 'Departure';
        const future = beyondLiveWindow(date);
        let liveError;
        // Skyscanner's future board is always empty, so go straight to its
        // observed timetable. Other providers may have real future schedules.
        if ((provider.supportsFutureDates !== false && provider.name !== 'skyscanner') || !future) {
            try {
                const flights = (await (outbound
                    ? provider.searchDepartures(city, date)
                    : provider.searchArrivals(city, date))).filter(flight => isFlightOnDate(flight, date, direction));
                if (flights.length || !future) return flights;
            } catch (error) {
                liveError = error;
            }
        }
        if (!future && !liveError) {
            return [];
        }
        const memory = await scheduleStore(direction);
        const records = (await memory.list()).filter(record =>
            (record.direction === 'departure') === outbound
            && (outbound ? record.destination?.code : record.origin?.code) === city
            && isDomesticFlight(record) && isSupportedCarrier(record.number));
        const flights = (await Promise.all(records.map(record =>
            scheduleLookup(memory, record.number, date, direction, { now: now() })
        ))).filter(flight => flight && (future || flight.lastSeen >= istParts(now()).date));
        if (!flights.length && (memory.upstreamError || liveError)) throw memory.upstreamError || liveError;
        return flights.sort((a, b) =>
            (outbound ? a.scheduledDeparture - b.scheduledDeparture : a.scheduledArrival - b.scheduledArrival));
    }

    return { lookup, search };
}

module.exports = { createFlightSearch };
