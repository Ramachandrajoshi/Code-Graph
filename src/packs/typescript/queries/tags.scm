; TypeScript / TSX definitions and references.
;
; Capture vocabulary follows the upstream tree-sitter `tags.scm` convention so
; that grammars' own query files can be vendored for other languages without
; translation:
;
;   @definition.<kind>  the whole construct (its byte range becomes the node)
;   @name               the identifier naming it
;   @reference.<kind>   a use of some symbol
;   @receiver           the object part of a member call, for resolution
;
; Order matters only for readability; tree-sitter evaluates all patterns.

;; ---------------------------------------------------------------- definitions

(class_declaration
  name: (type_identifier) @name) @definition.class

(abstract_class_declaration
  name: (type_identifier) @name) @definition.class

(interface_declaration
  name: (type_identifier) @name) @definition.interface

(type_alias_declaration
  name: (type_identifier) @name) @definition.type

(enum_declaration
  name: (identifier) @name) @definition.enum

(function_declaration
  name: (identifier) @name) @definition.function

(generator_function_declaration
  name: (identifier) @name) @definition.function

(method_definition
  name: [(property_identifier) (private_property_identifier)] @name) @definition.method

(abstract_method_signature
  name: (property_identifier) @name) @definition.method

(method_signature
  name: (property_identifier) @name) @definition.method

(public_field_definition
  name: [(property_identifier) (private_property_identifier)] @name) @definition.field

(property_signature
  name: (property_identifier) @name) @definition.field

; `const handler = () => {}` and `const Klass = class {}` read as definitions of
; the function/class, not of a variable — that is what a developer means when
; they search for `handler`.
(lexical_declaration
  (variable_declarator
    name: (identifier) @name
    value: [(arrow_function) (function_expression)])) @definition.function

(lexical_declaration
  (variable_declarator
    name: (identifier) @name
    value: (class))) @definition.class

; Ambient declarations. These are the entire content of a .d.ts file, which is
; how every dependency's API is read — without them, dependency documentation
; extracts nothing at all.
(function_signature
  name: (identifier) @name) @definition.function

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
; The namespace-object pattern is everywhere, and without this the members are
; invisible: `color.dim()` resolves to nothing even though `color` itself was
; imported and proven. That turns a whole category of real call edges into
; unresolved noise.
(pair
  key: [(property_identifier) (string)] @name
  value: [(arrow_function) (function_expression)]) @definition.method

(pair
  key: [(property_identifier) (string)] @name
  value: [(string) (number) (true) (false) (null) (object) (array)]) @definition.field

(object
  (shorthand_property_identifier) @name @definition.field)

;; ---------------------------------------------------------------- references

; Bare call: foo()
(call_expression
  function: (identifier) @name) @reference.call

; Member call: obj.foo() — the receiver is what makes cross-file resolution
; possible, so it is captured separately rather than folded into the name.
(call_expression
  function: (member_expression
    object: (_) @receiver
    property: (property_identifier) @name)) @reference.call

; new Foo()
(new_expression
  constructor: [(identifier) (member_expression property: (property_identifier))] @name) @reference.instantiates

(extends_clause
  value: [(identifier) (member_expression property: (property_identifier))] @name) @reference.extends

(implements_clause
  (type_identifier) @name) @reference.implements

; Type positions: `let x: Foo`, `function f(): Foo`.
(type_annotation
  (type_identifier) @name) @reference.type

(generic_type
  name: (type_identifier) @name) @reference.type

; Decorators are edges too: @Injectable() tells you a great deal about a class.
(decorator
  [(identifier) @name
   (call_expression function: (identifier) @name)]) @reference.decorates

; Local origin bindings: `const s = new Store()`, `const s: Store = ...`,
; `this.store = store`, `x ??= fallback`, and typed class fields.
(variable_declarator
  name: (identifier) @name
  value: (_) @receiver) @reference.bind

(variable_declarator
  name: (identifier) @name
  type: (type_annotation (type_identifier) @receiver)) @reference.bind

(public_field_definition
  name: [(property_identifier) (private_property_identifier)] @name
  type: (type_annotation (type_identifier) @receiver)) @reference.bind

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
; an element. The anchors keep the `of` keyword pair from matching across the
; body; both grammars expose `for_in_statement` with the same flat shape.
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

; Formal parameters in source order, with optional @receiver for type annotations.
(formal_parameters
  (required_parameter
    pattern: (identifier) @name
    type: (type_annotation (type_identifier) @receiver)?) @reference.param)

(formal_parameters
  (optional_parameter
    pattern: (identifier) @name
    type: (type_annotation (type_identifier) @receiver)?) @reference.param)

(formal_parameters
  (required_parameter
    pattern: (rest_pattern (identifier) @name)) @reference.param)

(formal_parameters
  (required_parameter
    pattern: (object_pattern (shorthand_property_identifier_pattern) @name @reference.param)))

(formal_parameters
  (required_parameter
    pattern: (object_pattern (object_assignment_pattern left: (shorthand_property_identifier_pattern) @name) @reference.param)))

(formal_parameters
  (required_parameter
    pattern: (object_pattern (pair_pattern value: (identifier) @name) @reference.param)))

(formal_parameters
  (required_parameter
    pattern: (object_pattern (pair_pattern value: (assignment_pattern left: (identifier) @name)) @reference.param)))

(formal_parameters
  (optional_parameter
    pattern: (object_pattern (shorthand_property_identifier_pattern) @name @reference.param)))

(formal_parameters
  (optional_parameter
    pattern: (object_pattern (object_assignment_pattern left: (shorthand_property_identifier_pattern) @name) @reference.param)))

(formal_parameters
  (optional_parameter
    pattern: (object_pattern (pair_pattern value: (identifier) @name) @reference.param)))

(formal_parameters
  (optional_parameter
    pattern: (object_pattern (pair_pattern value: (assignment_pattern left: (identifier) @name)) @reference.param)))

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
