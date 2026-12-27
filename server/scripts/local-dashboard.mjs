import express from 'express';
const app = express();
app.use(express.static('/dashboard'));
app.get('*', (_req, res) => res.sendFile('/dashboard/index.html'));
app.listen(5173);
