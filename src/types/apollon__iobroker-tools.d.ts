// Minimal, but honest typings for the parts of @apollon/iobroker-tools that this adapter uses.
// The package ships plain JavaScript without type definitions.
declare module '@apollon/iobroker-tools' {
    /** Called by `handleStateChange()` for a not acknowledged state change: the value converted to `common.type`, and the state */
    export type ObjectHelperStateChangeCallback = (
        value: ioBroker.StateValue,
        state: ioBroker.State,
    ) => void | Promise<void>;

    /** Object as given to `setOrUpdateObject()`: missing `type`, `common` and `native` are filled in by the helper */
    export interface ObjectHelperObject {
        type?: ioBroker.ObjectType;
        common?: object;
        native?: object;
    }

    export interface ObjectHelper {
        /** Must be called once before any other function */
        init(adapter: ioBroker.Adapter): void;

        /**
         * Queues the creation/update of an object (and optionally sets its value).
         * The JS implementation shifts the arguments: if `obtainCustomFields` is not an array, it is the value,
         * and if the value is a function, it is the state change callback.
         */
        setOrUpdateObject(
            id: string,
            obj: ObjectHelperObject,
            obtainCustomFields: string[] | undefined,
            value?: ioBroker.StateValue,
            stateChangeCallback?: ObjectHelperStateChangeCallback,
            createNow?: boolean | (() => void),
        ): void;
        setOrUpdateObject(
            id: string,
            obj: ObjectHelperObject,
            value?: ioBroker.StateValue,
            stateChangeCallback?: ObjectHelperStateChangeCallback,
            createNow?: boolean | (() => void),
        ): void;
        setOrUpdateObject(
            id: string,
            obj: ObjectHelperObject,
            stateChangeCallback: ObjectHelperStateChangeCallback,
            createNow?: boolean | (() => void),
        ): void;

        /** Writes all queued objects and calls the callback when done */
        processObjectQueue(callback?: () => void | Promise<void>): void;

        /** Dispatches a not acknowledged state change to the callback registered for the state */
        handleStateChange(id: string, state: ioBroker.State | null | undefined): void;

        /** Cache of the objects written in this run (ID without namespace): an unchanged object is not written again */
        adapterObjects: Record<string, ObjectHelperObject>;
    }

    export const objectHelper: ObjectHelper;
}
