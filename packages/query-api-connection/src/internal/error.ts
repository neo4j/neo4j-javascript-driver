import { newError } from 'neo4j-driver-core'
import { RawQueryError } from '../types.codec'

export default function errorFromResponse(response: { errors: RawQueryError[], error?: string }, defaultMessage: string) {
    return response.errors?.length > 0 ?
        newError(
            response.errors[response.errors.length - 1].message,
            response.errors[response.errors.length - 1].code
        ) :
        // @ts-expect-error this is for a missformated error response from the server
        newError(response.error ?? defaultMessage, error.PROTOCOL_ERROR)
}
