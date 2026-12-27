// Local-only test receiver. Keep delivery metadata, never retain payloads or header values.
import express from 'express';
const app = express();
const events = [];
app.use(express.json({ limit: '32kb' }));
app.get('/', (_req, res) => res.json(events));
app.post('/:channel', (req, res) => {
    const { channel } = req.params;
    const { body } = req;
    const title = channel === 'slack' ? body.attachments?.[0]?.blocks?.[0]?.text?.text : body.embeds?.[0]?.title;
    let event;
    if (['slack', 'discord'].includes(channel) && title) {
        if (title.includes('[RESOLVED]')) event = 'resolved';
        if (title.includes('[ALERT]')) event = 'triggered';
    } else if (channel === 'webhook' && ['alert.triggered', 'alert.resolved'].includes(body.event)) {
        event = body.event.split('.')[1];
    } else if (channel === 'oncall' && ['unavailable', 'warning', 'recovered'].includes(body.event)) {
        event = body.event;
    }
    if (!event) return res.sendStatus(400);
    const id = req.get('idempotency-key');
    if (!id || !events.some(row => row.id === id && row.channel === channel)) {
        events.unshift({ channel, event, id, time: Date.now() });
        if (events.length > 500) events.pop();
    }
    res.sendStatus(204);
});
app.listen(5070);
