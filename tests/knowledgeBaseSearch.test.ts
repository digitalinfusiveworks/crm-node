import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerFrom, extractSections, suggestFrom, Guide } from '../src/services/knowledgeBase/answers';

// Several guides, one per product area, like the real Knowledge Base: the search must pick the right
// section of the right guide, or ask which area is meant. No database is needed.
const meetings = '<div><h2>Schedule a meeting</h2><p>Open Meetings and select Schedule meeting.</p>'
  + '<h3>Basics</h3><p>Enter the title and choose the host.</p><h3>Who</h3><p>Add participants by entering their email addresses.</p></div>'
  + '<h2>Reschedule a meeting</h2><p>Select Reschedule and choose a new time.</p>'
  + '<h2>Cancel a meeting</h2><p>Select Cancel and confirm your cancellation.</p>'
  + '<h2>Connect Google Calendar</h2><p>Select Connect Google Calendar and authorize your account.</p>'
  + '<h2>Google Meet link is missing</h2><p>Check the host calendar connection and retry failed syncs.</p>';
const crm = '<h2>Leads</h2><h3>How do I add a lead?</h3><ol><li>Open Leads.</li><li>Select Add lead.</li></ol>'
  + '<h3>How do I import leads from a spreadsheet?</h3><p>Select Import and upload a CSV file.</p>'
  + '<h3>How do I export leads?</h3><p>Select Export on the Leads page.</p>'
  + '<h2>Sales targets</h2><h3>How do I set a sales target for a team member?</h3><p>Open Sales Targets, choose the person and enter the amount.</p>'
  + '<h3>Can I change a sales target after it starts?</h3><p>Yes. Edit the target and save.</p>'
  + '<h2>Meetings with leads</h2><h3>How do I schedule a meeting with a lead?</h3><p>Open the lead and select Schedule meeting.</p>';
const performance = '<h2>Goals and appraisals</h2><h3>How do I set a goal for an employee?</h3><p>Open Performance, choose the employee and add a goal.</p>'
  + '<h3>How do I start an appraisal cycle?</h3><p>Select New cycle and choose the review period.</p>';
const hrms = '<h2>Leave</h2><h3>How do I apply for leave?</h3><p>Open Leave, select Apply, choose the dates and submit.</p>'
  + '<h3>How do I check my leave balance?</h3><p>Your balance is shown at the top of the Leave page.</p>'
  + '<h2>Attendance</h2><h3>How do I mark my attendance?</h3><p>Select Check in on the Attendance page.</p>';
const finance = '<h2>Invoices</h2><h3>How do I create an invoice?</h3><p>Open Invoices and select New invoice.</p>'
  + '<h3>How do I send an invoice to a client?</h3><p>Open the invoice and select Send.</p>';

const guide = (title: string, html: string, id: string): Guide => ({
  articleId: id, revisionId: id + 'r', articleTitle: title, path: '/knowledge-base/' + id + '/article/guide',
  updatedAt: new Date(0), context: title, sections: extractSections(html, title),
});
const guides = [
  guide('Meetings guide', meetings, 'm'), guide('CRM guide: leads, deals and field sales', crm, 'c'),
  guide('Performance, recruitment and policies guide', performance, 'p'), guide('HRMS guide: attendance and leave', hrms, 'h'),
  guide('Finance guide', finance, 'f'),
];
const ask = (q: string) => answerFrom(guides, q);
const first = (q: string) => ask(q).answers[0]?.title;

test('a short question that fits several areas asks which one is meant', () => {
  const outcome = ask('how can i set target');
  assert.equal(outcome.state, 'clarify');
  assert.equal(outcome.answers.length, 0);
  const titles = outcome.suggestions.map(item => item.title);
  assert.ok(titles.includes('How do I set a sales target for a team member?'), titles.join('|'));
  assert.ok(titles.includes('How do I set a goal for an employee?'), titles.join('|'));
  assert.ok(new Set(outcome.suggestions.map(item => item.articleTitle)).size >= 2);
  assert.match(outcome.message, /more than one area/);
});

test('a specific question is answered directly from the right guide', () => {
  assert.equal(first('how to set a sales target'), 'How do I set a sales target for a team member?');
  assert.equal(ask('how to set a sales target').answers[0].articleTitle, 'CRM guide: leads, deals and field sales');
  assert.equal(first('how to set a goal for an employee'), 'How do I set a goal for an employee?');
  assert.equal(first('how do I apply for leave'), 'How do I apply for leave?');
  assert.equal(first('how can I check my leave balance'), 'How do I check my leave balance?');
  assert.equal(first('how to import leads'), 'How do I import leads from a spreadsheet?');
  assert.equal(first('how to export leads'), 'How do I export leads?');
  assert.equal(first('how to create an invoice'), 'How do I create an invoice?');
  assert.equal(first('how do i mark attendance'), 'How do I mark my attendance?');
});

test('naming the area wins over a feature that also appears in another area', () => {
  const outcome = ask('how can I schedule a meeting');
  assert.equal(outcome.state, 'answered');
  assert.equal(outcome.answers[0].title, 'Schedule a meeting');
  assert.equal(outcome.answers[0].articleTitle, 'Meetings guide');
});

test('wording and word-form differences still find the answer', () => {
  assert.equal(first('how to add new lead'), 'How do I add a lead?');
  assert.equal(first('can i edit my sales target after it starts'), 'Can I change a sales target after it starts?');
  assert.equal(first('how to bill a client with an invoice'), 'How do I send an invoice to a client?');
  assert.equal(first('how to send invoice'), 'How do I send an invoice to a client?');
});

test('spelling mistakes are corrected', () => {
  const outcome = ask('how to schdule a meetin');
  assert.equal(outcome.state, 'answered');
  assert.equal(outcome.answers[0].title, 'Schedule a meeting');
  assert.ok(outcome.corrected);
  assert.equal(first('how to export leds'), 'How do I export leads?');
  assert.equal(first('how to creat an invoce'), 'How do I create an invoice?');
});

test('existing meeting questions, including Hinglish ones, still work', () => {
  const only = [guides[0]];
  for (const [q, heading] of [
    ['how can I schedule a meeting', 'Schedule a meeting'], ['meeting book kaise karu', 'Schedule a meeting'],
    ['how to reschedule a meeting', 'Reschedule a meeting'], ['meeting ka time badalna hai', 'Reschedule a meeting'],
    ['how to cancel a meeting', 'Cancel a meeting'], ['how to add participants to a meeting', 'Who'],
    ['how to connect Google Calendar', 'Connect Google Calendar'], ['Google Meet link nahi aa raha', 'Google Meet link is missing'],
  ]) {
    const outcome = answerFrom(only, q);
    assert.equal(outcome.state, 'answered', q);
    assert.equal(outcome.answers.length, 1, q);
    assert.equal(outcome.answers[0].title, heading, q);
  }
  assert.deepEqual(answerFrom(only, 'how to schedule and cancel a meeting').answers.map(item => item.title).sort(), ['Cancel a meeting', 'Schedule a meeting']);
  const vague = answerFrom(only, 'meeting');
  assert.equal(vague.state, 'clarify');
  assert.equal(vague.answers.length, 0);
  assert.ok(vague.suggestions.some(item => item.title === 'Cancel a meeting'));
});

test('choosing a suggestion returns exactly that section', () => {
  const choice = ask('how can i set target').suggestions.find(item => item.title.includes('goal'))!;
  const outcome = answerFrom(guides, 'how can i set target', { article: choice.articleId, section: choice.sectionId });
  assert.equal(outcome.state, 'answered');
  assert.equal(outcome.answers[0].title, 'How do I set a goal for an employee?');
});

test('nothing is a dead end: related headings, then the list of guides', () => {
  const near = ask('what about my attendance report');
  assert.equal(near.state, 'clarify');
  assert.ok(near.suggestions.some(item => item.title === 'How do I mark my attendance?'));
  const none = ask('how to cancel a subscription refund');
  assert.equal(none.state, 'empty');
  assert.equal(none.suggestions.length, guides.length);
  assert.ok(none.suggestions.every(item => item.kind === 'guide' && item.path));
});

test('suggestions while typing', () => {
  assert.ok(suggestFrom(guides, 'sched').some(item => item.title === 'Schedule a meeting'));
  assert.ok(suggestFrom(guides, 'sales tar').some(item => item.title.includes('sales target')));
  assert.ok(suggestFrom(guides, 'leav').some(item => item.title === 'How do I apply for leave?'));
  assert.deepEqual(suggestFrom(guides, 'a'), []);
});
