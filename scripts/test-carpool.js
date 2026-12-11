const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');

// A separate process keeps the server's store and configuration isolated from
// real student data, SMTP, and flight providers, even when .env is configured.
if (process.argv.includes('--fixture')) {
    Object.assign(process.env, {
        PORT: '0', CARPOOL_TEST_HOOKS: '1', FLIGHT_PROVIDER: 'stub',
        FIREBASE_PROJECT_ID: '', FIREBASE_CLIENT_EMAIL: '', FIREBASE_PRIVATE_KEY: '',
        SMTP_HOST: 'smtp.example.test', SMTP_USER: 'test@example.test', SMTP_PASS: 'test-only',
        SMTP_FROM: 'test@example.test', GOOGLE_MAPS_API_KEY: '',
        CRON_SECRET: 'carpool-test-cron',
        BIRTHDAY_RUN_ON_START: '', DOTENV_CONFIG_QUIET: 'true'
    });
    if (process.env.CARPOOL_TEST_SCENARIO === 'partial-flight-schedule') {
        const providers = require('./flight-provider');
        const stub = providers.stubProvider();
        const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
        providers.getFlightProvider = () => ({
            ...stub,
            listBoard: async (date, direction) => {
                if (date !== today) throw new Error('Tomorrow board unavailable');
                return direction === 'Departure' ? stub.searchDepartures('DEL', date) : stub.searchArrivals('DEL', date);
            }
        });
    }
    const messages = [];
    require('nodemailer').createTransport = () => ({
        sendMail: async ({ to, subject }) => { messages.push({ to, subject }); }
    });
    process.on('message', command => {
        if (command === 'clear-mail') messages.length = 0;
        if (command === 'clear-mail' || command === 'read-mail') process.send({ messages });
    });
    const express = require('express');
    const listen = express.application.listen;
    express.application.listen = function (...args) {
        const server = listen.apply(this, args);
        server.once('listening', async () => {
            const token = await this.__test.mintTestSession({
                usn: '0000000001', email: 'carpool-test@example.test', name: 'Test Student'
            });
            const peerToken = await this.__test.mintTestSession({
                usn: '0000000003', email: 'peer@example.test', name: 'Other Student'
            });
            process.send({ base: `http://127.0.0.1:${server.address().port}`, token, peerToken });
        });
        return server;
    };
    require('../server');
} else {
    const { before, beforeEach, after, test } = require('node:test');
    let fixture;
    let base;
    let token;
    let peerToken;
    let testClient = 0;
    const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);

    before(async () => {
        fixture = fork(__filename, ['--fixture'], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
        const ready = once(fixture, 'message');
        const failed = once(fixture, 'exit').then(([code]) => {
            throw new Error(`Carpool fixture exited before startup (${code})`);
        });
        ({ base, token, peerToken } = await Promise.race([ready.then(([message]) => message), failed]));
    }, { timeout: 10000 });

    after(async () => {
        if (fixture && fixture.exitCode === null && fixture.signalCode === null) {
            const exited = once(fixture, 'exit');
            fixture.kill();
            await exited;
        }
    });

    async function api(path, body, session = token) {
        const response = await fetch(`${base}/api/carpool${path}`, {
            method: body ? 'POST' : 'GET',
            headers: {
                Authorization: `Bearer ${session}`, 'Content-Type': 'application/json',
                // Independent cases represent different clients, so exercising
                // the full suite does not exhaust one user's production quota.
                'X-Forwarded-For': `192.0.2.${testClient}`
            },
            ...(body ? { body: JSON.stringify(body) } : {})
        });
        return { status: response.status, data: await response.json() };
    }

    async function mail(command = 'read-mail') {
        const response = once(fixture, 'message');
        fixture.send(command);
        return (await response)[0].messages;
    }

    beforeEach(async () => {
        testClient += 1;
        for (const session of [token, peerToken]) {
            const { data } = await api('/overview', undefined, session);
            for (const trip of data.myRequests) {
                assert.equal((await api('/cancel', { requestId: trip.id }, session)).status, 200);
            }
        }
        await mail('clear-mail');
    });

    test('flight lookup defaults to arrivals into BLR', async () => {
        const { status, data } = await api(`/flights?number=6E2134&date=${date}`);
        assert.equal(status, 200);
        assert.equal(data.flight.destination.code, 'BLR');
        assert.ok(Number.isFinite(data.flight.scheduledArrival));
    });

    test('departure lookup returns a flight leaving BLR and posts the previewed time', async () => {
        const { status, data } = await api(`/flights?number=6E2134&date=${date}&direction=Departure`);
        assert.equal(status, 200);
        assert.equal(data.flight.origin.code, 'BLR');
        assert.equal(data.flight.direction, 'departure');
        assert.ok(Number.isFinite(data.flight.scheduledDeparture));
        const saved = await api('/requests', {
            direction: 'airport', flightNumber: data.flight.number, flightDate: date,
            reachMinutes: 120, travelMinutes: 90, waitMinutes: 30
        });
        assert.equal(saved.status, 200);
        assert.equal(Date.parse(saved.data.request.time), data.flight.scheduledDeparture - 210 * 60000);
    });

    test('invalid flight directions are rejected', async () => {
        const { status } = await api(`/flights?number=6E2134&date=${date}&direction=sideways`);
        assert.equal(status, 400);
    });

    test('arrival trips add the selected terminal buffer', async () => {
        const { data } = await api(`/flights?number=6E2134&date=${date}&direction=Arrival`);
        const saved = await api('/requests', {
            direction: 'hostel', flightNumber: data.flight.number, flightDate: date,
            bufferMinutes: 35, waitMinutes: 60
        });
        assert.equal(saved.status, 200);
        assert.equal(Date.parse(saved.data.request.time), data.flight.scheduledArrival + 35 * 60000);
    });

    test('manual trips can be posted, edited, viewed and cancelled', async () => {
        const time = new Date(Date.now() + 86400000).toISOString();
        const created = await api('/requests', { direction: 'hostel', time, waitMinutes: 30 });
        assert.equal(created.status, 200);
        assert.equal(created.data.request.time, time);
        const edited = await api('/requests', {
            requestId: created.data.requestId, direction: 'hostel', time, waitMinutes: 60
        });
        assert.equal(edited.status, 200);
        const overview = await api('/overview');
        assert.equal(overview.data.requests.length, 1);
        assert.equal(overview.data.myRequest.waitMinutes, 60);
        assert.equal((await api('/cancel', {})).status, 200);
        const cancelled = await api('/overview');
        assert.equal(cancelled.data.myRequest, null);
        assert.equal(cancelled.data.locked, true);
    });

    test('booking accepts trips 90 days ahead and rejects trips beyond the limit', async () => {
        const time = new Date(Date.now() + 90 * 86400000 - 60000).toISOString();
        const accepted = await api('/requests', { direction: 'airport', time });
        assert.equal(accepted.status, 200);
        assert.equal(accepted.data.request.time, time);
        const rejected = await api('/requests', {
            direction: 'airport', time: new Date(Date.now() + 91 * 86400000).toISOString()
        });
        assert.equal(rejected.status, 400);
        assert.equal(rejected.data.error, 'Pick a time within the next 90 days');
        const overview = await api('/overview');
        assert.equal(overview.data.myRequests.length, 1);
        assert.equal(overview.data.myRequest.id, accepted.data.requestId);
    });

    test('outbound and return trips coexist; edits and cancellations affect only the selected trip', async () => {
        const outboundTime = new Date(Date.now() + 12 * 86400000).toISOString();
        const returnTime = new Date(Date.now() + 28 * 86400000).toISOString();
        const outbound = await api('/requests', { direction: 'airport', time: outboundTime });
        const inbound = await api('/requests', { direction: 'hostel', time: returnTime });
        assert.equal(outbound.status, 200);
        assert.equal(inbound.status, 200);
        const selected = await api(`/overview?requestId=${inbound.data.requestId}`);
        assert.equal(selected.data.myRequests.length, 2);
        assert.equal(selected.data.activeStudents, 1);
        assert.equal(selected.data.myRequest.id, inbound.data.requestId);
        assert.equal((await api('/cancel', {})).status, 400);
        const edited = await api('/requests', {
            requestId: inbound.data.requestId, direction: 'hostel', time: returnTime, waitMinutes: 60
        });
        assert.equal(edited.data.requestId, inbound.data.requestId);
        assert.equal((await api('/overview')).data.myRequests.length, 2);
        assert.equal((await api('/cancel', { requestId: inbound.data.requestId })).status, 200);
        const remaining = (await api('/overview')).data.myRequests;
        assert.equal(remaining.length, 1);
        assert.equal(remaining[0].id, outbound.data.requestId);
        assert.equal(remaining[0].time, outboundTime);
    });

    test('students cannot edit or cancel another student’s trip', async () => {
        const time = new Date(Date.now() + 86400000).toISOString();
        const owned = await api('/requests', { direction: 'hostel', time });
        assert.equal((await api('/requests', {
            requestId: owned.data.requestId, direction: 'hostel', time
        }, peerToken)).status, 404);
        assert.equal((await api('/cancel', { requestId: owned.data.requestId }, peerToken)).status, 404);
        assert.equal((await api('/overview')).data.myRequests.length, 1);
    });

    test('matches belong to the selected trip, and a student never matches their own other trips', async () => {
        const outboundTime = new Date(Date.now() + 86400000).toISOString();
        const returnTime = new Date(Date.now() + 3 * 86400000).toISOString();
        const outbound = await api('/requests', { direction: 'airport', time: outboundTime });
        const inbound = await api('/requests', { direction: 'hostel', time: returnTime });
        const peer = await api('/requests', { direction: 'hostel', time: returnTime }, peerToken);
        const outgoing = await api(`/overview?requestId=${outbound.data.requestId}`);
        const returning = await api(`/overview?requestId=${inbound.data.requestId}`);
        assert.equal(outgoing.data.matches.length, 0);
        assert.equal(returning.data.matches.length, 1);
        assert.equal(returning.data.matches[0].requestId, peer.data.requestId);
        assert.equal(returning.data.matches[0].youWaitMinutes, 0);
        assert.equal(Object.hasOwn(returning.data.matches[0], 'usn'), false);
    });

    test('outbound and return matches each email both travellers once, and edits do not duplicate email', async () => {
        const outboundTime = new Date(Date.now() + 86400000).toISOString();
        const returnTime = new Date(Date.now() + 3 * 86400000).toISOString();
        const mine = await api('/requests', { direction: 'airport', time: outboundTime });
        await api('/requests', { direction: 'airport', time: outboundTime }, peerToken);
        await api('/requests', { direction: 'hostel', time: returnTime });
        await api('/requests', { direction: 'hostel', time: returnTime }, peerToken);
        let messages = [];
        for (let attempt = 0; attempt < 50; attempt += 1) {
            messages = await mail();
            if (messages.length >= 4) break;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(messages.length, 4);
        assert.equal(messages.filter(message => message.to === 'carpool-test@example.test').length, 2);
        assert.equal(messages.filter(message => message.to === 'peer@example.test').length, 2);
        await api('/requests', {
            requestId: mine.data.requestId, direction: 'airport', time: outboundTime, waitMinutes: 60
        });
        // A following request also gives the asynchronous notification work a
        // chance to finish before checking the stub transport's deliveries.
        await api('/overview');
        assert.equal((await mail()).length, 4);
    });

    test('public entry pages and carpool assets load, while private APIs require a session', async () => {
        for (const path of ['/', '/carpool', '/yearbook', '/admin.html', '/intake', '/carpool.js', '/carpool.css']) {
            assert.equal((await fetch(`${base}${path}`)).status, 200, path);
        }
        for (const path of ['/overview', '/flights/cities', `/flights?number=6E505&date=${date}`,
            `/flights/search?from=DEL&date=${date}`, `/flights/departures?to=DEL&date=${date}`,
            '/travel-estimate']) {
            assert.equal((await fetch(`${base}/api/carpool${path}`)).status, 401, path);
        }
        assert.equal((await fetch(`${base}/api/carpool/requests`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
        })).status, 401);
    });

    test('nightly refresh preserves successful boards when tomorrow’s source fails', { timeout: 10000 }, async () => {
        const partial = fork(__filename, ['--fixture'], {
            env: { ...process.env, CARPOOL_TEST_SCENARIO: 'partial-flight-schedule' },
            stdio: ['ignore', 'ignore', 'ignore', 'ipc']
        });
        try {
            const [{ base: partialBase }] = await once(partial, 'message');
            const url = `${partialBase}/api/cron/flight-schedule`;
            assert.equal((await fetch(url)).status, 401);
            const response = await fetch(url, { headers: { Authorization: 'Bearer carpool-test-cron' } });
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.equal(result.success, true);
            assert.equal(result.degraded, true);
            assert.equal(result.failures.length, 2);
            assert.equal(result.written, 4);
        } finally {
            const exited = once(partial, 'exit');
            partial.kill();
            await exited;
        }
    });
}
