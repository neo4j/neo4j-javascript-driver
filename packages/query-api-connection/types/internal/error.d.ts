import { RawQueryError } from '../types.codec';
export default function errorFromResponse(response: {
    errors: RawQueryError[];
    error?: string;
}, defaultMessage: string): import("neo4j-driver-core").Neo4jError;
