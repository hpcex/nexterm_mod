Fixtures for the API importer / exporter tests (`src/__tests__/apiImport*.test.ts`, `apiExport.test.ts`).

`*.bruno.json` hold what Bruno itself writes when it imports the fixture next to it: the
collection is converted with `@usebruno/converters` (MIT License, Copyright (c) Anoop M D,
Anusree P S and Contributors) and written with `@usebruno/filestore` in the yml format, the code
path of Bruno's "Import collection" (bruno-electron `renderer:import-collection`). The tests check
that Nexterm's importers produce the same OpenCollection files.

They were generated with the two scripts here, run against an install of the Bruno packages
outside the repository (they are not dependencies of Nexterm):

    npm install --prefix <dir> @usebruno/converters @usebruno/filestore
    node gen-bruno-reference.cjs <dir>/node_modules postman postman-v21.postman_collection.json postman-v21.bruno.json postman.postman_environment.json
    node gen-bruno-reference.cjs <dir>/node_modules openapi petstore-openapi3.yaml petstore-openapi3.bruno.json
    node gen-bruno-reference.cjs <dir>/node_modules openapi swagger2.json swagger2.bruno.json
    node gen-bruno-reference-bru.cjs <dir>/node_modules bru-collection bru-collection.bruno.json

There is no Insomnia reference: Bruno's Insomnia converter drops folder settings, scripts and the
item order and duplicates v4 requests, so those tests check Nexterm's output directly.
