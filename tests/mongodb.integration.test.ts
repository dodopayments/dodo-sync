// Integration test for the MongoDB sync path. Runs against a real MongoDB
// server (no mocks): set MONGODB_URI, e.g. mongodb://127.0.0.1:27017.
// The test writes through the same functions DodoSync uses for the
// `mongodb` database and reads the documents back with a separate
// MongoClient connection.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import mongoose from 'mongoose';
import type DodoPayments from 'dodopayments';
import { DodoSync } from '../src/index';
import {
    AddCustomersMongoDB,
    AddLicenceMongoDB,
    AddPaymentsMongoDB,
    AddSubscriptionsMongoDB
} from '../src/database-integrations/mongodb';

const baseURI = process.env.MONGODB_URI;
if (!baseURI) {
    throw new Error('MONGODB_URI must be set to run the MongoDB integration test');
}

const dbName = `dodo_sync_it_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const uri = withDbName(baseURI, dbName);

function withDbName(connectionString: string, name: string): string {
    const url = new URL(connectionString);
    url.pathname = `/${name}`;
    return url.toString();
}

const customer: DodoPayments.Customers.Customer = {
    business_id: 'bus_it_1',
    created_at: '2026-12-01T00:00:00Z',
    customer_id: 'cus_it_1',
    email: 'it@example.com',
    name: 'Integration Test',
    metadata: { source: 'it' }
};

const licence: DodoPayments.LicenseKeys.LicenseKey = {
    id: 'lic_it_1',
    brand_id: 'brand_it_1',
    business_id: 'bus_it_1',
    created_at: '2026-12-01T00:00:00Z',
    customer_id: 'cus_it_1',
    instances_count: 0,
    key: 'KEY-IT-1',
    product_id: 'pdt_it_1',
    source: 'auto',
    status: 'active',
    activations_limit: 5
};

const customerDetails: DodoPayments.Payments.CustomerLimitedDetails = {
    customer_id: 'cus_it_1',
    email: 'it@example.com',
    name: 'Integration Test'
};

function payment(id: string, total: number): DodoPayments.Payments.PaymentListResponse {
    return {
        billing_country: 'US',
        brand_id: 'brand_it_1',
        created_at: '2026-12-01T00:00:00Z',
        currency: 'USD',
        customer: customerDetails,
        digital_products_delivered: false,
        has_license_key: false,
        includes_usage: false,
        is_multi_subscription: false,
        metadata: {},
        payment_id: id,
        payment_provider: 'stripe',
        retry_attempt: 0,
        service_periods: [],
        subscription_ids: [],
        total_amount: total
    };
}

function subscription(id: string, status: DodoPayments.Subscriptions.SubscriptionStatus): DodoPayments.Subscriptions.SubscriptionListResponse {
    return {
        billing: { country: 'US' },
        billing_mode: 'normal',
        cancel_at_next_billing_date: false,
        created_at: '2026-12-01T00:00:00Z',
        currency: 'USD',
        customer: customerDetails,
        discounts: [],
        has_payment_method: true,
        metadata: {},
        next_billing_date: '2027-01-01T00:00:00Z',
        on_demand: false,
        pause_at_next_billing_date: false,
        payment_frequency_count: 1,
        payment_frequency_interval: 'Month',
        previous_billing_date: '2026-12-01T00:00:00Z',
        product_id: 'pdt_it_1',
        quantity: 1,
        recurring_pre_tax_amount: 999,
        status,
        subscription_id: id,
        subscription_period_count: 12,
        subscription_period_interval: 'Month',
        tax_inclusive: false,
        trial_period_days: 0,
        trial_type: 'none'
    };
}

// Separate client, so reads do not go through the mongoose models under test.
const reader = new mongoose.mongo.MongoClient(uri);
const db = reader.db(dbName);

let sync: DodoSync;

beforeAll(async () => {
    sync = new DodoSync({
        database: 'mongodb',
        databaseURI: uri,
        scopes: ['payments', 'subscriptions', 'licences', 'customers'],
        dodoPaymentsOptions: { bearerToken: 'not-used-by-this-test' }
    });
    await sync.init();
    await reader.connect();
});

afterAll(async () => {
    await db.dropDatabase();
    await reader.close();
    await sync.disconnect();
});

describe('MongoDB sync path', () => {
    test('init() connects mongoose to the database named in the URI', () => {
        expect(mongoose.connection.readyState).toBe(mongoose.ConnectionStates.connected);
        expect(mongoose.connection.name).toBe(dbName);
    });

    test('customers are written and read back by customer_id', async () => {
        await AddCustomersMongoDB([customer]);
        const doc = await db.collection<{ _id: string }>('customers').findOne({ _id: 'cus_it_1' });
        expect(doc).toMatchObject({ _id: 'cus_it_1', ...customer });
    });

    test('licences are written and read back by id', async () => {
        await AddLicenceMongoDB(licence);
        const doc = await db.collection<{ _id: string }>('licences').findOne({ _id: 'lic_it_1' });
        expect(doc).toMatchObject({ _id: 'lic_it_1', ...licence });
    });

    test('payments are upserted: a re-sync updates in place without duplicates', async () => {
        await AddPaymentsMongoDB([payment('pay_it_1', 1000), payment('pay_it_2', 2000)]);
        await AddPaymentsMongoDB([payment('pay_it_1', 1500)]);

        const payments = db.collection<{ _id: string }>('payments');
        expect(await payments.countDocuments()).toBe(2);
        expect(await payments.findOne({ _id: 'pay_it_1' })).toMatchObject({ total_amount: 1500, currency: 'USD' });
        expect(await payments.findOne({ _id: 'pay_it_2' })).toMatchObject({ total_amount: 2000 });
    });

    test('subscriptions keep nested objects and update status on re-sync', async () => {
        await AddSubscriptionsMongoDB([subscription('sub_it_1', 'active')]);
        await AddSubscriptionsMongoDB([subscription('sub_it_1', 'cancelled')]);

        const subscriptions = db.collection<{ _id: string }>('subscriptions');
        expect(await subscriptions.countDocuments()).toBe(1);
        const doc = await subscriptions.findOne({ _id: 'sub_it_1' });
        expect(doc).toMatchObject({
            status: 'cancelled',
            billing: { country: 'US' },
            customer: { customer_id: 'cus_it_1' }
        });
    });

    test('empty batches are a no-op', async () => {
        await AddPaymentsMongoDB([]);
        expect(await db.collection('payments').countDocuments()).toBe(2);
    });
});
