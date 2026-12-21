; JavaScript definitions and references.
;
; Deliberately NOT shared with the TypeScript query file. The two grammars have
; different node types — `type_identifier`, `abstract_class_declaration` and
; `public_field_definition` do not exist in the JavaScript grammar — and a query
; naming a node the grammar has never heard of fails to compile entirely rather
; than degrading. One shared file would mean neither language works.

;; ---------------------------------------------------------------- definitions

(class_declaration
  name: (identifier) @name) @definition.class

(function_declaration
  name: (identifier) @name) @definition.function

(generator_function_declaration
  name: (identifier) @name) @definition.function

(method_definition
  name: [(property_identifier) (private_property_identifier)] @name) @definition.method

(field_definition
  property: [(property_identifier) (private_property_identifier)] @name) @definition.field

; `const handler = () => {}` reads as a function definition, because that is what
; a developer means when they search for `handler`.
(lexical_declaration
  (variable_declarator
    name: (identifier) @name
    value: [(arrow_function) (function_expression)])) @definition.function

(lexical_declaration
  (variable_declarator
    name: (identifier) @name
    value: (class))) @definition.class

(variable_declaration
  (variable_declarator
    name: (identifier) @name
    value: [(arrow_function) (function_expression)])) @definition.function

; Module-level bindings.
;
; Two anchors are needed. The @definition capture must sit on the declaration,
; NOT on the enclosing (program ...) — a capture on `program` gives the node the
; byte range of the entire file, which makes every later definition its child.
; But anchoring on `program` alone misses `export const X`, because that nests
; the declaration inside an export_statement — and exported constants are
; precisely the ones worth indexing.
(program
  (lexical_declaration
    (variable_declarator
      name: (identifier) @name)) @definition.const)

(export_statement
  (lexical_declaration
    (variable_declarator
      name: (identifier) @name)) @definition.const)

(program
  (variable_declaration
    (variable_declarator
      name: (identifier) @name)) @definition.var)

(export_statement
  (variable_declaration
    (variable_declarator
      name: (identifier) @name)) @definition.var)

; Properties of an object literal: `const color = { dim: (s) => ... }`.
;
; The namespace-object pattern is everywhere in JavaScript, and without this the
; members are invisible: `color.dim()` resolves to nothing even though `color`
; itself was imported and proven. That turns a whole category of real call edges
; into unresolved noise.
(pair
  key: [(property_identifier) (string)] @name
  value: [(arrow_function) (function_expression)]) @definition.method

(pair
  key: [(property_identifier) (string)] @name
  value: [(string) (number) (true) (false) (null) (object) (array)]) @definition.field

; Shorthand: `const api = { create, destroy }`
(object
  (shorthand_property_identifier) @name @definition.field)

; CommonJS exports: `exports.foo = ...` / `module.exports.foo = ...`
(assignment_expression
  left: (member_expression
    object: (identifier) @_exports
    property: (property_identifier) @name)
  (#eq? @_exports "exports")) @definition.function

;; ---------------------------------------------------------------- references

(call_expression
  function: (identifier) @name) @reference.call

(call_expression
  function: (member_expression
    object: (_) @receiver
    property: (property_identifier) @name)) @reference.call

(new_expression
  constructor: [(identifier) (member_expression property: (property_identifier))] @name) @reference.instantiates

(class_heritage
  [(identifier) @name
   (member_expression property: (property_identifier) @name)]) @reference.extends

(decorator
  [(identifier) @name
   (call_expression function: (identifier) @name)]) @reference.decorates

; Local origin bindings: `const s = new Store()`, `this.store = store`, `x ??= fallback`.
(variable_declarator
  name: (identifier) @name
  value: (_) @receiver) @reference.bind

(assignment_expression
  left: [(identifier) (member_expression)] @name
  right: (_) @receiver) @reference.bind

(augmented_assignment_expression
  left: [(identifier) (member_expression)] @name
  right: (_) @receiver) @reference.bind

; `for (const q of QUESTIONS)` binds the loop variable to the iterable, so
; member calls on it (`q.ask(ctx)`) keep the arguments that flow into the
; callbacks stored in the array. Without this the loop variable has no origin
; and every parameter of every sibling element method silently loses it.
; `for..in` is deliberately not matched: there the variable holds a key, not
; an element. The grammar is flat (`for`, `const`, name, `of`, iterable) and
; the anchors keep the keyword pair from matching across the body.
(for_in_statement
  (identifier) @name
  .
  "of"
  .
  (_) @receiver) @reference.bind

; Object destructuring from an expression: `const { store, registry: reg } = expr`.
(variable_declarator
  name: (object_pattern (shorthand_property_identifier_pattern) @name)
  value: (_) @receiver) @reference.bind_prop

(variable_declarator
  name: (object_pattern
    (object_assignment_pattern left: (shorthand_property_identifier_pattern) @name))
  value: (_) @receiver) @reference.bind_prop

(variable_declarator
  name: (object_pattern
    (pair_pattern
      key: (property_identifier) @name
      value: (identifier) @alias))
  value: (_) @receiver) @reference.bind_prop

; Formal parameters in source order (anchor on each parameter so byte-order
; sorting preserves positional indices when plain and default params are mixed).
(formal_parameters (identifier) @name @reference.param)
(formal_parameters (assignment_pattern left: (identifier) @name) @reference.param)
(formal_parameters (rest_pattern (identifier) @name) @reference.param)
(formal_parameters (object_pattern (shorthand_property_identifier_pattern) @name @reference.param))
(formal_parameters (object_pattern (object_assignment_pattern left: (shorthand_property_identifier_pattern) @name) @reference.param))
(formal_parameters (object_pattern (pair_pattern value: (identifier) @name) @reference.param))
(formal_parameters (object_pattern (pair_pattern value: (assignment_pattern left: (identifier) @name)) @reference.param))
(formal_parameters (assignment_pattern left: (object_pattern (shorthand_property_identifier_pattern) @name @reference.param)))
(formal_parameters (assignment_pattern left: (object_pattern (object_assignment_pattern left: (shorthand_property_identifier_pattern) @name) @reference.param)))
(formal_parameters (assignment_pattern left: (object_pattern (pair_pattern value: (identifier) @name) @reference.param)))
(formal_parameters (assignment_pattern left: (object_pattern (pair_pattern value: (assignment_pattern left: (identifier) @name)) @reference.param)))
(arrow_function parameter: (identifier) @name @reference.param)

; Returned expressions (block return and concise arrow body).
(return_statement (_) @name) @reference.return
(arrow_function
  body: [(identifier) (member_expression) (call_expression) (new_expression) (await_expression)] @name) @reference.return

; Call-site positional and options-object arguments for interprocedural origin flow.
(call_expression
  function: (_) @receiver
  arguments: (arguments . [(identifier) (member_expression)] @name)) @reference.arg0

(call_expression
  function: (_) @receiver
  arguments: (arguments . (_) . [(identifier) (member_expression)] @name)) @reference.arg1

(call_expression
  function: (_) @receiver
  arguments: (arguments . (_) . (_) . [(identifier) (member_expression)] @name)) @reference.arg2

(call_expression
  function: (_) @receiver
  arguments: (arguments . (_) . (_) . (_) . [(identifier) (member_expression)] @name)) @reference.arg3

(new_expression
  constructor: (_) @receiver
  arguments: (arguments . [(identifier) (member_expression)] @name)) @reference.arg0

(new_expression
  constructor: (_) @receiver
  arguments: (arguments . (_) . [(identifier) (member_expression)] @name)) @reference.arg1

(new_expression
  constructor: (_) @receiver
  arguments: (arguments . (_) . (_) . [(identifier) (member_expression)] @name)) @reference.arg2

(new_expression
  constructor: (_) @receiver
  arguments: (arguments . (_) . (_) . (_) . [(identifier) (member_expression)] @name)) @reference.arg3

(new_expression
  constructor: (_) @receiver
  arguments: (arguments (object (shorthand_property_identifier) @name))) @reference.arg_opt

(new_expression
  constructor: (_) @receiver
  arguments: (arguments (object (pair key: (property_identifier) @name value: [(identifier) (member_expression)] @alias)))) @reference.arg_opt

(call_expression
  function: (_) @receiver
  arguments: (arguments (object (shorthand_property_identifier) @name))) @reference.arg_opt

(call_expression
  function: (_) @receiver
  arguments: (arguments (object (pair key: (property_identifier) @name value: [(identifier) (member_expression)] @alias)))) @reference.arg_opt
