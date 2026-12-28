import { createServer } from './app.ts'

const server = createServer()
const url = await server.listen({ port: Number(process.env.API_PORT ?? 3100), host: '127.0.0.1' })
console.log('ELN API', url)
