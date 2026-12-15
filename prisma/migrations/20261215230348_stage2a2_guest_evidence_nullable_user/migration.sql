-- DropForeignKey
ALTER TABLE "Evidence" DROP CONSTRAINT "Evidence_userId_fkey";

-- AlterTable
ALTER TABLE "Evidence" ALTER COLUMN "userId" DROP NOT NULL;

-- AddForeignKey
ALTER TABLE "Evidence" ADD CONSTRAINT "Evidence_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
