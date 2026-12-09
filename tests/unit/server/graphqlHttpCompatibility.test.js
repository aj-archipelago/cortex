import test from 'ava';
import http from 'node:http';
import express from 'express';
import { ApolloServer } from '@apollo/server';
import { expressMiddleware } from '@as-integrations/express4';
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer';

test('Apollo 5 and Express 4 serve GraphQL and preserve validation failures', async t => {
    const app = express();
    const httpServer = http.createServer(app);
    const server = new ApolloServer({
        typeDefs: 'type Query { hello: String! }',
        resolvers: { Query: { hello: () => 'ok' } },
        plugins: [ApolloServerPluginDrainHttpServer({ httpServer })],
    });
    await server.start();
    app.use('/graphql', express.json(), expressMiddleware(server));
    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    t.teardown(() => server.stop());
    const url = `http://127.0.0.1:${httpServer.address().port}/graphql`;
    const valid = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: '{ hello }' }) });
    t.is(valid.status, 200);
    t.deepEqual(await valid.json(), { data: { hello: 'ok' } });
    const invalid = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: '{ missing }' }) });
    t.is(invalid.status, 400);
    t.is((await invalid.json()).errors[0].extensions.code, 'GRAPHQL_VALIDATION_FAILED');
});
