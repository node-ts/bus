> These are the docs of 1.x, which is unmaintained; for 2.x see https://node-ts.github.io/bus.

# Messages

Messages are small pieces of data that get passed around between services. They can define an instruction to perform an action, or report that something has just occurred.

Messages are sent by a publisher and received by 0 to many subscribers depending on the type of message and if your system requires it to be handled.
