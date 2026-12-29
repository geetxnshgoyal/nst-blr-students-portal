'use strict';

// Uses a fake database and mailer. Unlike test-birthday-scheduler.js, it sends nothing.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkBirthdaysAndSendEmails } = require('./birthday-scheduler');

const today = new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata' }).replaceAll('/', '-');

async function reminderFor(birthdayStudents) {
    const students = [
        ...birthdayStudents.map(s => ({ birthday: today, email: `${s.usn}@example.test`, ...s })),
        { usn: '99', name: 'Classmate', email: 'classmate@example.test', birthday: '' }
    ];
    const ref = { create: async () => {}, set: async () => {}, update: async () => {} };
    const firestore = {
        collection: name => ({
            doc: () => ref,
            get: async () => ({ forEach: fn => name === 'students' && students.forEach(s => fn({ id: s.usn, data: () => s })) })
        }),
        runTransaction: async fn => fn({ get: async () => ({ data: () => ({}) }), update() {} })
    };
    const mails = [];
    await checkBirthdaysAndSendEmails(firestore, { sendMail: async mail => { mails.push(mail); } });
    const reminders = mails.filter(mail => mail.bcc);
    assert.equal(reminders.length, 1);
    assert.deepEqual(reminders[0].bcc, ['classmate@example.test']);
    return reminders[0].html;
}
const links = html => [...html.matchAll(/https:\/\/wa\.me\/(\d+)\?text=([^"]+)/g)].map(m => [m[1], decodeURIComponent(m[2])]);

test('a shared birthday gives each person their own WhatsApp button', async () => {
    const html = await reminderFor([
        { usn: '1', name: 'Asha Rao', mobile_number: '98765 43210' },
        { usn: '2', name: 'Vikram Shah', mobile_number: 919876543211 },
        { usn: '3', name: 'No Number' }
    ]);
    assert.deepEqual(links(html), [
        ['919876543210', 'Happy Birthday, Asha Rao!'],
        ['919876543211', 'Happy Birthday, Vikram Shah!']
    ]);
    assert.match(html, /Wish Asha Rao on WhatsApp/);
    assert.match(html, /Wish Vikram Shah on WhatsApp/);
});

test('a single birthday keeps its one button', async () => {
    const html = await reminderFor([{ usn: '1', name: 'Asha Rao', mobile_number: '9876543210' }]);
    assert.equal(links(html).length, 1);
    assert.match(html, /Wish them on WhatsApp/);
});
