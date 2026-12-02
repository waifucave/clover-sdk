// The session sandbox objects a host may change while the session runs (`Query.setAdditionalDirectories`). A child engine given one of these as its `sandbox` HOLDS IT, not a copy,
// so a folder the host withdraws is withdrawn from every child (a running one included, a grandchild too): there is one write-root list per session tree.
export const liveSandboxes = new WeakSet<object>();
