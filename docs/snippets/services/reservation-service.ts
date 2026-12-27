// A stand-in for your own service, such as one that writes to a database
export const reservationService = {
  reserveRoom: async (roomId: string, bookingId: string): Promise<void> => {
    console.log(`Reserved room ${roomId} for booking ${bookingId}`)
  }
}
