import prisma from "@/lib/prisma/client";
import type { PaymentInput } from "@/lib/validators/payment";

export class PaymentService {
    private static async nextReceiptNumber(tx: typeof prisma, paidAt: Date) {
        const year = paidAt.getFullYear();
        const counter = await (tx as any).receiptCounter.upsert({
            where: { year },
            create: { year, sequence: 1 },
            update: { sequence: { increment: 1 } },
            select: { sequence: true },
        });

        const seq = String(counter.sequence).padStart(4, "0");
        return `BRDP_${year}_${seq}`;
    }

    /**
     * Process a fee payment with full validation and ledger update.
     * Uses database transaction for consistency.
     */
    static async processPayment(data: PaymentInput, createdBy: string) {
        return prisma.$transaction(async (tx) => {
            // 1. Fetch & lock the fee ledger entry
            const ledger = await tx.feeLedger.findUnique({
                where: { id: data.feeLedgerId },
                include: { student: true },
            });

            if (!ledger) throw new Error("Fee ledger entry not found");
            if (ledger.studentId !== data.studentId) {
                throw new Error("Student ID mismatch with fee ledger");
            }

            // 2. Validate payment amounts
            const remainingAmount = ledger.totalAmount - ledger.paidAmount;
            const currentAmount = data.amount || 0;
            const historicalAmount = data.historicalAmount || 0;

            if (currentAmount <= 0 && historicalAmount <= 0) {
                throw new Error("Total payment amount must be greater than zero");
            }

            if (currentAmount > remainingAmount) {
                throw new Error(
                    `Current payment (₹${currentAmount}) exceeds remaining balance (₹${remainingAmount}) for Semester ${ledger.semester}.`
                );
            }

            // 3. Handle Historical Payments
            const payments = [];
            let lastPayment = null;

            if (historicalAmount > 0) {
                const histDate = new Date(data.historicalDate || new Date());
                const histReceiptNumber = await PaymentService.nextReceiptNumber(tx as any, histDate);
                
                const histPayment = await tx.payment.create({
                    data: {
                        studentId: data.studentId,
                        feeLedgerId: data.feeLedgerId, // Link to current ledger so it shows in history
                        amount: historicalAmount,
                        paymentMode: "CASH",
                        transactionId: null,
                        receiptNumber: histReceiptNumber,
                        remarks: "Historical Payment (Past Record)",
                        paidAt: histDate,
                        createdBy,
                    },
                });
                payments.push(histPayment);
                lastPayment = histPayment;
                // Note: We DO NOT add this to ledger.paidAmount because it is for past semesters!
            }

            // 4. Handle Current Payment
            let newPaidAmount = ledger.paidAmount;
            let newStatus = ledger.status;

            if (currentAmount > 0) {
                const receiptNumber = await PaymentService.nextReceiptNumber(tx as any, new Date());
                const payment = await tx.payment.create({
                    data: {
                        studentId: data.studentId,
                        feeLedgerId: data.feeLedgerId,
                        amount: currentAmount,
                        paymentMode: data.paymentMode,
                        transactionId: data.transactionId || null,
                        receiptNumber,
                        remarks: data.remarks || null,
                        paidAt: new Date(),
                        createdBy,
                    },
                });
                payments.push(payment);
                lastPayment = payment;

                newPaidAmount = ledger.paidAmount + currentAmount;
                newStatus = newPaidAmount >= ledger.totalAmount ? "PAID" : newPaidAmount > 0 ? "PARTIAL" : "PENDING";

                await tx.feeLedger.update({
                    where: { id: data.feeLedgerId },
                    data: {
                        paidAmount: newPaidAmount,
                        status: newStatus,
                    },
                });
            }

            // 5. Audit log
            const totalPayment = currentAmount + historicalAmount;
            await tx.auditLog.create({
                data: {
                    userId: createdBy,
                    action: "PAYMENT",
                    module: "Payment",
                    details: `Payment of ₹${totalPayment} received for ${ledger.student.fullName} (Sem ${ledger.semester}). Receipts generated.`,
                },
            });

            return {
                payment: lastPayment,
                updatedLedger: {
                    id: ledger.id,
                    semester: ledger.semester,
                    totalAmount: ledger.totalAmount,
                    paidAmount: newPaidAmount,
                    remaining: ledger.totalAmount - newPaidAmount,
                    status: newStatus,
                },
            };
        });
    }

    /**
     * Get all payments with optional filters
     */
    static async getAll(params: {
        page?: number;
        limit?: number;
        studentId?: string;
        feeLedgerId?: string;
        startDate?: string;
        endDate?: string;
    }) {
        const page = params.page || 1;
        const limit = params.limit || 10;
        const skip = (page - 1) * limit;

        const where: Record<string, unknown> = {
            student: { is: {} },
            feeLedger: { is: {} },
        };

        if (params.studentId) where.studentId = params.studentId;
        if (params.feeLedgerId) where.feeLedgerId = params.feeLedgerId;

        if (params.startDate || params.endDate) {
            where.paidAt = {};
            if (params.startDate) (where.paidAt as Record<string, unknown>).gte = new Date(params.startDate);
            if (params.endDate) (where.paidAt as Record<string, unknown>).lte = new Date(params.endDate);
        }

        const [payments, total] = await Promise.all([
            prisma.payment.findMany({
                where,
                skip,
                take: limit,
                include: {
                    student: {
                        select: {
                            id: true,
                            fullName: true,
                            rollNo: true,
                        },
                    },
                    feeLedger: {
                        select: {
                            semester: true,
                            totalAmount: true,
                            paidAmount: true,
                            status: true,
                        },
                    },
                },
                orderBy: { paidAt: "desc" },
            }),
            prisma.payment.count({ where }),
        ]);

        return {
            payments,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        };
    }

    /**
     * Get a single payment by ID
     */
    static async getById(id: string) {
        const payment = await prisma.payment.findUnique({
            where: { id },
            include: {
                student: {
                    include: {
                        course: true,
                        session: true,
                    },
                },
                feeLedger: true,
            },
        });

        if (!payment) throw new Error("Payment not found");
        return payment;
    }

    /**
     * Get payment history for a student
     */
    static async getStudentPayments(studentId: string) {
        return prisma.payment.findMany({
            where: { studentId },
            include: {
                feeLedger: {
                    select: { semester: true, totalAmount: true, paidAmount: true, status: true },
                },
            },
            orderBy: { paidAt: "desc" },
        });
    }
}
