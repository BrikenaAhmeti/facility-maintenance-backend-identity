import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { eq } from 'drizzle-orm';
import { Database } from '../database/database';
import { registrationRequests } from '../database/identity-schema';
import { invalidCheckoutCredential, requireCheckoutCredential } from './checkout-credential';
import { checkoutStatus, findCheckoutInvoice } from './checkout-store';

export class GetCheckoutQuery extends Query<Awaited<ReturnType<typeof checkoutStatus>>> {
  constructor(
    readonly registrationRequestId: string,
    readonly credential: string,
  ) {
    super();
  }
}

@QueryHandler(GetCheckoutQuery)
export class GetCheckoutHandler implements IQueryHandler<GetCheckoutQuery> {
  constructor(private readonly database: Database) {}

  execute({ registrationRequestId, credential }: GetCheckoutQuery) {
    return this.database.client.transaction(
      async (transaction) => {
        await requireCheckoutCredential(transaction, registrationRequestId, credential);
        const [request] = await transaction
          .select()
          .from(registrationRequests)
          .where(eq(registrationRequests.id, registrationRequestId));
        if (!request) throw invalidCheckoutCredential();

        const invoice = await findCheckoutInvoice(transaction, request.id);
        return checkoutStatus(transaction, request, invoice);
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}
