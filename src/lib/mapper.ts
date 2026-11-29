import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type {
    DatapointDefinition,
    Dps,
    ParsedSchema,
    SchemaDefinition,
    SchemaExtDefinition,
    SchemaInfo,
} from './types';

/** lib/schema.json lives outside of build/, so it is resolved relative to build/lib */
const SCHEMA_FILE = join(__dirname, '..', '..', 'lib', 'schema.json');

/**
 * Knows the schemas of the Tuya products: the ones from lib/schema.json and the ones learned at runtime.
 *
 * lib/schema.json needs a lot of RAM, so it is only loaded when a schema is requested and can be dropped again
 * with `clearLoadedSchemas()`. Schemas that were used or learned stay in `knownLocalSchemas`.
 */
export class SchemaMapper {
    private readonly knownLocalSchemas: Record<string, SchemaInfo> = {};
    private knownSchemas: Record<string, SchemaInfo> | undefined = undefined;

    public constructor(private readonly log: (message: string) => void) {}

    private loadSchemas(): void {
        try {
            this.knownSchemas = JSON.parse(readFileSync(SCHEMA_FILE, 'utf-8'));
        } catch (err) {
            this.log(`Error while loading Schema information: ${err}`);
        }
    }

    public clearLoadedSchemas(): void {
        this.knownSchemas = undefined;
    }

    /**
     * Remembers the schema of a product
     *
     * @returns true if the schema was not known before (or differs from the known one)
     */
    public addSchema(productKey: string | undefined, schema: SchemaInfo | undefined): boolean {
        if (!productKey || !schema) {
            return false;
        }
        let knownSchema: SchemaInfo | undefined = this.knownLocalSchemas[productKey];
        if (!knownSchema) {
            if (!this.knownSchemas) {
                this.loadSchemas();
            }
            // as in JS: throws if lib/schema.json could not be loaded
            knownSchema = this.knownSchemas![productKey];
        }
        if (knownSchema) {
            if (
                isDeepStrictEqual(knownSchema.schema, schema.schema) &&
                isDeepStrictEqual(knownSchema.schemaExt, schema.schemaExt)
            ) {
                return false;
            }
        }
        this.knownLocalSchemas[productKey] = schema;
        return true;
    }

    public getSchema(productKey: string | undefined): ParsedSchema | null {
        // `productKey` may be undefined for devices without product key: it is then looked up as "undefined", like in JS
        const key = String(productKey);
        if (!this.knownLocalSchemas[key]) {
            if (!this.knownSchemas) {
                this.loadSchemas();
            }
            // as in JS: throws if lib/schema.json could not be loaded
            if (!this.knownSchemas![key]) {
                return null;
            }
            this.knownLocalSchemas[key] = this.knownSchemas![key];
        }

        const schema = this.knownLocalSchemas[key];

        let res: ParsedSchema | null;
        try {
            res = {
                schema: JSON.parse(schema.schema),
                schemaExt: JSON.parse(schema.schemaExt),
            };
        } catch (err) {
            this.log(` Parse Error in Schema for ${productKey}: ${err}`);
            res = null;
        }

        return res;
    }
}

function defineRole(obj: Pick<DatapointDefinition, 'type' | 'read' | 'write'>): string {
    // Try to set roles
    let role = '';
    if (obj.type === 'boolean') {
        if (obj.read && !obj.write) {
            // Boolean, read-only --> Sensor OR Indicator!
            role = 'sensor';
        } else if (obj.write && !obj.read) {
            // Boolean, write-only --> Button
            role = 'button';
        } else if (obj.read && obj.write) {
            // Boolean, read-write --> Switch
            role = 'switch';
        }
    } else if (obj.type === 'number') {
        if (obj.read && !obj.write) {
            // Number, read-only --> Value
            role = 'value';
        } else if (obj.write && !obj.read) {
            // Boolean, write-only --> ?? Level?
            role = 'level';
        } else if (obj.read && obj.write) {
            // Number, read-write --> Level
            role = 'level';
        }
    } else if (obj.type === 'string') {
        role = 'text';
    }
    return role;
}

/** Same as `def.code === ... && def.id === ...` for the thermostats that report 0.5 degrees as 1 */
export function isHalfDegreeDatapoint(def: { code?: unknown; id?: unknown; property?: { step?: number } }): boolean {
    return (
        ((def.code === 'TempSet' && def.id === 2) ||
            (def.code === 'TempCurrent' && def.id === 3) ||
            (def.code === 'floorTemp' && def.id === 102)) &&
        !!def.property &&
        def.property.step === 5
    );
}

export function getObjectsForSchema(
    schema: SchemaDefinition[] | false | undefined,
    schemaExt: SchemaExtDefinition[] | null | undefined,
    dpNames: Record<string, string> | undefined,
): DatapointDefinition[] {
    const objs: DatapointDefinition[] = [];
    if (!schema || !Array.isArray(schema)) {
        return objs;
    }
    schema.forEach(def => {
        // `type`, `read`, `write`, `name` and `role` are always set below
        const common = {} as DatapointDefinition;
        if (!def.property) {
            switch (def.type) {
                case 'raw':
                    common.type = 'string';
                    common.encoding = 'base64';
                    break;
                default:
                    return;
            }
        } else {
            switch (def.property.type) {
                case 'Integer': // Cloud Schema
                case 'value':
                    common.type = 'number';
                    break;
                case 'Boolean': // Cloud Schema
                case 'bool':
                    common.type = 'boolean';
                    break;
                case 'Json': // Cloud Schema
                case 'string':
                    common.type = 'string';
                    break;
                case 'bitmap':
                    common.type = 'number';
                    break;
                case 'Enum': // Cloud Schema
                case 'enum':
                    common.type = 'number';
                    if (def.property.range && Array.isArray(def.property.range)) {
                        const states: Record<string, string> = {};
                        common.states = states;
                        def.property.range.forEach((val, index) => {
                            states[index] = val;
                        });
                        if (def.desc && def.desc !== '') {
                            const descDetails = def.desc.split('\\n');
                            if (descDetails?.length) {
                                const range = def.property.range;
                                descDetails.forEach(val => {
                                    const desc = val.match(/([0-9]+):(.*)/);
                                    if (desc?.[0] && desc[1]) {
                                        const index = range.indexOf(desc[0].toString());
                                        if (index !== -1) {
                                            states[desc[0].toString()] += ` (${desc[1]})`;
                                        }
                                    }
                                });
                                def.desc = '';
                            }
                        }
                    }
                    break;
                case 'raw':
                    common.type = 'string';
                    common.encoding = 'base64';
                    break;
                default:
                    common.type = 'string';
            }
            // Bitmaps are bit fields (e.g. fault codes), so unit/min/max/scale do not apply. Some product schemas
            // wrongly contain them, copied from other datapoints: "less than min" warnings and wrongly scaled values (#769)
            const isBitmap = def.property.type === 'bitmap';
            if (!isBitmap) {
                common.unit = def.property.unit || def.desc || undefined;
            }
            if (common.type === 'number' && !isBitmap) {
                common.min = typeof def.property.min === 'number' ? def.property.min : undefined;
                common.max = typeof def.property.max === 'number' ? def.property.max : undefined;

                common.scale = def.property.scale || undefined;
                if ((def.code === 'cur_power' || def.code === 'cur_voltage') && !common.scale) {
                    common.scale = 1;
                } else if (def.code === 'bright_value' && !common.scale && common.min === 10 && common.max === 1000) {
                    common.scale = 1;
                    common.unit = '%';
                }

                if (typeof common.scale === 'number' && common.scale !== 0) {
                    if (common.min) {
                        common.min = Math.floor(common.min * Math.pow(10, -common.scale) * 100) / 100;
                    }
                    if (common.max) {
                        common.max = Math.floor(common.max * Math.pow(10, -common.scale) * 100) / 100;
                    }
                }
                if (isHalfDegreeDatapoint(def)) {
                    // Special case because we know that this is in 0.5 degrees
                    if (common.min) {
                        common.min /= 2;
                    }
                    if (common.max) {
                        common.max /= 2;
                    }
                }
            }
        }

        common.read = def.mode.includes('r');
        common.write = def.mode.includes('w');
        if (!common.read && !common.write) {
            common.read = true;
        }

        common.name = dpNames?.[def.id] ? dpNames[def.id] : def.code;
        common.id = def.id;

        const role = defineRole(common);
        if (role !== '') {
            common.role = role;
        }
        if (!common.role) {
            common.role = 'state';
        }

        if (schemaExt) {
            schemaExt.forEach(ext => {
                if (ext.id === common.id) {
                    switch (ext.inputType) {
                        case 'percent':
                            common.unit = '%';
                            break;
                    }
                }
            });
        }
        common.native = def;
        objs.push(common);
    });
    return objs;
}

export function getObjectsForData(data: Dps | undefined, allowWrite: boolean): DatapointDefinition[] {
    const objs: DatapointDefinition[] = [];
    if (!data) {
        return objs;
    }

    for (const id in data) {
        if (!Object.prototype.hasOwnProperty.call(data, id)) {
            continue;
        }
        const value = data[id];
        let type: DatapointDefinition['type'];
        switch (typeof value) {
            case 'boolean':
            case 'string':
            case 'number':
                type = typeof value as DatapointDefinition['type'];
                break;
            default:
                type = 'string';
        }
        // `role` is always set below
        const common: DatapointDefinition = {
            type,
            read: true,
            write: !!allowWrite,
            name: id,
            id,
        } as DatapointDefinition;

        const role = defineRole(common);
        if (role !== '') {
            common.role = role;
        }
        if (!common.role) {
            common.role = 'state';
        }

        common.native = {};
        objs.push(common);
    }
    return objs;
}
