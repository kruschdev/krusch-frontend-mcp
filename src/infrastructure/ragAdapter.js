/**
 * @module infrastructure/ragAdapter
 * Infrastructure adapter wiring rag-engine searchRag into the domain searchProvider contract (ARCH-01).
 */
import { searchRag } from '../rag-engine.js';
import { setDefaultSearchProvider, setSearchProvider, searchProvider } from '../domain/searchProvider.js';

setDefaultSearchProvider(searchRag);

export { searchProvider, setSearchProvider, setDefaultSearchProvider };
export default searchProvider;
